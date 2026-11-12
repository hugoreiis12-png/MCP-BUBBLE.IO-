#!/usr/bin/env node
// Cron de decisão do guard do chave_gr. Rodar a cada 2 min (launchd/n8n).
// Padrão: só decide e imprime. --apply grava config+evento. Corte real só com GR_ENFORCE=1.
// Env: BUBBLE_API_TOKEN, GR_API_ROOT (padrão: version-test), GR_CONFIG_ID, GR_ALERT_WEBHOOK (opcional)
// ponytail: E2/E3 não medidos (sem sinal de saída no workflow); pontos de upgrade ao final.
const ROOT = process.env.GR_API_ROOT ?? "https://comprover.bubbleapps.io/version-test/api/1.1";
const CONFIG_ID = process.env.GR_CONFIG_ID ?? "1793627724376x248586913601540160";
const TOKEN = process.env.BUBBLE_API_TOKEN;
const MIN = 60_000;

// Pura: (config, e1, now) -> { estado, modo, decisao } | null (sem mudança).
export function decide(c, e1, now) {
  const lim = c.limiar_curta ?? 6;
  const ate = c.bloqueado_ate ? Date.parse(c.bloqueado_ate) : 0;
  const desde = c.bloqueio_desde ? Date.parse(c.bloqueio_desde) : 0;
  const cooldownOk = now - desde >= (c.cooldown_min ?? 15) * MIN;
  switch (c.estado) {
    case "normal":
      return e1 >= lim ? { estado: "suspeita", decisao: "e1_acima_do_limiar" } : null;
    case "suspeita":
      if (e1 >= lim) return { estado: "bloqueado", decisao: "loop_confirmado" };
      return e1 < lim / 2 ? { estado: "normal", decisao: "e1_normalizou" } : null;
    case "bloqueado":
      return now > ate ? { estado: "resfriamento", decisao: "ttl_expirou" } : null;
    case "resfriamento":
      return e1 === 0 && cooldownOk ? { estado: "normal", decisao: "silencio_confirmado" } : null;
    default:
      return { estado: "normal", decisao: "estado_desconhecido_reset" };
  }
}

const h = { Authorization: `Bearer ${TOKEN}`, "Content-Type": "application/json" };
const call = async (path, init) => {
  const r = await fetch(`${ROOT}${path}`, { headers: h, ...init });
  if (!r.ok) throw new Error(`${r.status} ${path}: ${(await r.text()).slice(0, 200)}`);
  return r.json();
};
// Data API não tem /count: limit=1 devolve count + remaining.
const count = async (constraints) => {
  const q = encodeURIComponent(JSON.stringify(constraints));
  const { response: r } = await call(`/obj/chave_gr?limit=1&constraints=${q}`);
  return r.count + r.remaining;
};

async function main() {
  if (!TOKEN) throw new Error("BUBBLE_API_TOKEN ausente");
  const apply = process.argv.includes("--apply");
  const enforce = process.env.GR_ENFORCE === "1";
  const now = Date.now();
  const { response: c } = await call(`/obj/gr_guarda_config/${CONFIG_ID}`);

  if (c.ultima_execucao_cron && now - Date.parse(c.ultima_execucao_cron) < 90_000)
    return console.log(JSON.stringify({ skip: "single-flight" }));
  if (apply)
    await call(`/obj/gr_guarda_config/${CONFIG_ID}`, {
      method: "PATCH",
      body: JSON.stringify({ ultima_execucao_cron: new Date(now).toISOString() }),
    });

  const since = new Date(now - (c.janela_curta_min ?? 3) * MIN).toISOString();
  const e1 = await count([
    { key: "Created Date", constraint_type: "greater than", value: since },
    { key: "CHAVE", constraint_type: "is_empty" },
    { key: "id", constraint_type: "is_empty" },
  ]);

  const d = decide(c, e1, now);
  console.log(JSON.stringify({ ts: new Date(now).toISOString(), estado: c.estado, e1, decisao: d?.decisao ?? "sem_mudanca", apply, enforce }));
  if (!d || !apply) return;

  const ttl = (c.ttl_base_min ?? 15) * 4 ** (c.reincidencias ?? 0);
  const entrou = d.estado === "bloqueado";
  const patch = {
    estado: d.estado,
    e1_janela: e1,
    bloqueio_ativo: entrou,
    // `modo` (lido pelo guard do workflow) NÃO é gravado aqui: no live o corte é o estado base
    // ("shield"); desligar é decisão manual. ponytail: escalonar modo via cron só se o corte virar dinâmico.
    motivo: d.decisao,
    ...(entrou && {
      bloqueio_desde: new Date(now).toISOString(),
      bloqueado_ate: new Date(now + Math.min(ttl, 1440) * MIN).toISOString(),
      reincidencias: (c.reincidencias ?? 0) + 1,
    }),
  };
  await call(`/obj/gr_guarda_config/${CONFIG_ID}`, { method: "PATCH", body: JSON.stringify(patch) });
  await call("/obj/gr_guarda_eventos", {
    method: "POST",
    body: JSON.stringify({ estado_anterior: c.estado, estado_novo: d.estado, e1_janela: e1, e2_janela: 0, decisao: d.decisao, ttl_min: entrou ? Math.min(ttl, 1440) : 0, origem: "cron", detalhe: enforce ? "enforce" : "dry_run" }),
  });
  if (process.env.GR_ALERT_WEBHOOK)
    await fetch(process.env.GR_ALERT_WEBHOOK, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify({ text: `chave_gr guard: ${c.estado} -> ${d.estado} (e1=${e1}, ${enforce ? "enforce" : "dry_run"})` }) });
}

// Check mínimo: node deploy/gr-guarda-cron.mjs --selftest
if (process.argv.includes("--selftest")) {
  const assert = (await import("node:assert/strict")).default;
  const now = Date.now();
  assert.equal(decide({ estado: "normal" }, 5, now), null);
  assert.equal(decide({ estado: "normal" }, 6, now).estado, "suspeita");
  assert.equal(decide({ estado: "suspeita" }, 6, now).estado, "bloqueado");
  assert.equal(decide({ estado: "suspeita" }, 2, now).estado, "normal");
  assert.equal(decide({ estado: "suspeita" }, 4, now), null);
  assert.equal(decide({ estado: "bloqueado", bloqueado_ate: new Date(now + MIN).toISOString() }, 9, now), null);
  assert.equal(decide({ estado: "bloqueado", bloqueado_ate: new Date(now - MIN).toISOString() }, 9, now).estado, "resfriamento");
  assert.equal(decide({ estado: "resfriamento", bloqueio_desde: new Date(now - 20 * MIN).toISOString() }, 0, now).estado, "normal");
  assert.equal(decide({ estado: "resfriamento", bloqueio_desde: new Date(now - 5 * MIN).toISOString() }, 0, now), null);
  assert.equal(decide({ estado: "resfriamento", bloqueio_desde: new Date(now - 20 * MIN).toISOString() }, 1, now), null);
  console.log("selftest ok");
} else if (import.meta.url === (await import("node:url")).pathToFileURL(process.argv[1]).href) {
  main().catch((e) => { console.error(e.message); process.exit(1); });
}
// Upgrade: E2 (precisa de campo de status escrito pelo workflow), E3, janela longa (limiar_longa),
// reset da reincidência após 24 h limpo, heartbeat horário, alerta "bloqueado > 24 h".
