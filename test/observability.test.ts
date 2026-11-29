import { mkdtemp, mkdir, utimes, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { backendWorkflowIndex, latestDesignExport, queryAudit, rankBreakdown, summarizeDaily } from "../src/core/observability.js";

const day = (date: string, live: number, platform = "web") => ({ date: `${date}T00:00:00.000Z`, platform, test_workload_used: 1, live_workload_used: live, total_workload_used: live + 1 });

describe("métricas de workload", () => {
  it("soma as plataformas de cada dia e acha o pico fora da curva", () => {
    const rows = [
      ...Array.from({ length: 10 }, (_, i) => day(`2026-11-${String(i + 1).padStart(2, "0")}`, 100)),
      day("2026-11-01", 5, "unknown"),
      day("2026-11-11", 1000),
    ];
    const s = summarizeDaily(rows);
    expect(s.dias).toBe(11);
    expect(s.serie[0]).toEqual({ data: "2026-11-01", test: 2, live: 105 });
    expect(s.total_live).toBe(10 * 100 + 5 + 1000);
    expect(s.pico).toEqual({ data: "2026-11-11", live: 1000 });
    expect(s.picos_anormais.map((p) => p.data)).toEqual(["2026-11-11"]);
  });

  it("série constante não tem pico anormal", () => {
    expect(summarizeDaily([day("2026-11-01", 50), day("2026-11-02", 50)]).picos_anormais).toEqual([]);
    expect(summarizeDaily([]).pico).toBeNull();
  });

  it("ranqueia com participação e troca id de workflow por nome", () => {
    const names = backendWorkflowIndex({
      api: { k1: { id: "bWhaI", properties: { wf_name: "sap_vendas", expose: true, auth_unecessary: true } } },
    });
    const ranked = rankBreakdown([{ tag: "outro", workload_used: 25 }, { tag: "bWhaI", workload_used: 75 }], names);
    expect(ranked.map((r) => [r.tag, r.participacao])).toEqual([["bWhaI", 75], ["outro", 25]]);
    expect(ranked[0]!.workflow).toEqual({ nome: "sap_vendas", publico: true, ignora_privacidade: false });
    expect(ranked[1]!.workflow).toBeUndefined();
  });

  it("acha o export mais recente do app, ignorando outros apps", async () => {
    const dir = await mkdtemp(join(tmpdir(), "bb-obs-"));
    await mkdir(join(dir, "design"));
    for (const [name, when] of [["app-test-1.bubble", 1000], ["app-test-2.bubble", 2000], ["outro-test-3.bubble", 3000]] as const) {
      await writeFile(join(dir, "design", name), "{}");
      await utimes(join(dir, "design", name), when, when);
    }
    expect(await latestDesignExport(dir, "app")).toBe(join(dir, "design", "app-test-2.bubble"));
    expect(await latestDesignExport(join(dir, "nada"), "app")).toBeUndefined();
  });
});

describe("consulta ao log de auditoria", () => {
  const log = [
    { ts: "2026-11-01T00:00:00Z", tool: "bubble_query", env: "test", ok: true, ms: 100 },
    { ts: "2026-11-02T00:00:00Z", tool: "bubble_query", env: "test", ok: false, ms: 900 },
    { ts: "2026-11-03T00:00:00Z", tool: "bubble_schema", env: "live", ok: true, ms: 50 },
  ].map((e) => JSON.stringify(e)).join("\n") + "\n{linha quebrada\n";

  it("agrega por tool com erros e latência", () => {
    const r = queryAudit(log);
    expect(r.total).toBe(3);
    expect(r.por_tool[0]).toEqual({ tool: "bubble_query", chamadas: 2, erros: 1, p50_ms: 900, p95_ms: 900, max_ms: 900 });
  });

  it("filtra por tool, sucesso, ambiente, período e duração", () => {
    expect(queryAudit(log, { ok: false }).filtradas).toBe(1);
    expect(queryAudit(log, { env: "live" }).results.map((e) => e.tool)).toEqual(["bubble_schema"]);
    expect(queryAudit(log, { since: "2026-11-02T00:00:00Z" }).filtradas).toBe(2);
    expect(queryAudit(log, { minMs: 500, tool: "bubble_query" }).filtradas).toBe(1);
    expect(queryAudit(log, { limit: 1 }).results).toHaveLength(1);
  });
});
