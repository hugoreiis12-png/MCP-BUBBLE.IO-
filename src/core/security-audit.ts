import { createHash } from "node:crypto";
import { FIELD_PATTERNS, type FindingKind } from "./recon.js";

/**
 * Auditoria estática do design exportado (`.bubble`): acha problemas de
 * segurança sem tráfego contra o app. Nunca devolve o valor de um segredo —
 * só onde está e uma impressão digital (sha256 curto) para conferir.
 */
export type Severity = "critical" | "high" | "medium" | "low" | "info";

export const SEVERITY_RANK: Record<Severity, number> = { critical: 4, high: 3, medium: 2, low: 1, info: 0 };

export interface SecurityFinding {
  regra: string;
  gravidade: Severity;
  titulo: string;
  onde: string;
  detalhe?: string;
  correcao: string;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);
const entries = (v: unknown): Array<[string, Obj]> => (isObj(v) ? (Object.entries(v).filter(([, x]) => isObj(x)) as Array<[string, Obj]>) : []);

export const fingerprint = (secret: string) => `sha256:${createHash("sha256").update(secret).digest("hex").slice(0, 8)}`;

const SECRET_PATTERNS: Array<{ label: string; re: RegExp; severity: Severity; note?: string }> = [
  { label: "JWT", re: /eyJ[\w-]{8,}\.eyJ[\w-]{8,}\.[\w-]{8,}/g, severity: "high" },
  { label: "chave de acesso AWS", re: /\bAKIA[0-9A-Z]{16}\b/g, severity: "critical" },
  { label: "chave Stripe live", re: /\b[rs]k_live_[0-9A-Za-z]{16,}\b/g, severity: "critical" },
  { label: "token GitHub", re: /\bgh[pousr]_[A-Za-z0-9]{36,}\b/g, severity: "critical" },
  { label: "chave privada", re: /-----BEGIN [A-Z ]*PRIVATE KEY-----/g, severity: "critical" },
  { label: "chave de API Google", re: /\bAIza[0-9A-Za-z_-]{35}\b/g, severity: "low", note: "chaves web do Google são públicas por natureza: restrinja por domínio e API no console" },
];

/**
 * Varre todas as strings de um nó e devolve um achado por segredo distinto.
 * `browser`: o nó vai para o navegador (páginas, reutilizáveis, settings.client_safe).
 * `server`: fica no servidor (workflows de backend) — risco menor, mas segue em texto no design.
 */
function scanSecrets(node: unknown, onde: string, out: SecurityFinding[], exposure: "browser" | "server"): void {
  const seen = new Set<string>();
  const visit = (v: unknown): void => {
    if (typeof v === "string") {
      for (const p of SECRET_PATTERNS) {
        for (const m of v.match(p.re) ?? []) {
          const fp = fingerprint(m);
          if (seen.has(fp)) continue;
          seen.add(fp);
          const browser = exposure === "browser";
          out.push({
            regra: "segredo-embutido",
            gravidade: browser || SEVERITY_RANK[p.severity] < SEVERITY_RANK.medium ? p.severity : "medium",
            titulo: `${p.label} embutido no design${browser ? " (vai para o navegador)" : " (fica no servidor)"}`,
            onde,
            detalhe: `${fp}${p.note ? ` — ${p.note}` : ""}`,
            correcao: browser
              ? "Tire o valor do design, troque a credencial (ela já foi exposta a quem abre a página) e use-a só no servidor (API Connector Private ou workflow de backend)."
              : "Mova o valor para um parâmetro Private do API Connector: no workflow ele fica em texto no design e em todo export.",
          });
        }
      }
    } else if (Array.isArray(v)) v.forEach(visit);
    else if (isObj(v)) Object.values(v).forEach(visit);
  };
  visit(node);
}

const KIND_SEVERITY: Record<FindingKind, Severity> = { credential: "critical", pii: "high", sensitive: "high" };

function fieldKind(name: string): FindingKind | undefined {
  return FIELD_PATTERNS.find((p) => p.re.test(name))?.kind;
}

const liveFields = (type: Obj): Array<[string, string, string]> =>
  entries(type.fields)
    .map(([key, f]) => [key, String(f.display ?? key), String(f.value ?? "")] as [string, string, string])
    .filter(([, display]) => !/- deleted$/.test(display));

/** Tipos cuja regra "everyone" deixa qualquer visitante ler campos sensíveis. */
function auditPrivacy(design: Obj, out: SecurityFinding[]): void {
  for (const [key, type] of entries(design.user_types)) {
    const roles = isObj(type.privacy_role) ? Object.keys(type.privacy_role) : [];
    // Medido no app: sem nenhuma regra além de "everyone", o Bubble ignora as restrições dela e o tipo fica público.
    const onlyEveryone = roles.every((r) => r === "everyone");
    const perms = onlyEveryone
      ? { view_all: true, search_for: true }
      : isObj(type.privacy_role) && isObj(type.privacy_role.everyone) && isObj(type.privacy_role.everyone.permissions)
        ? type.privacy_role.everyone.permissions
        : {};
    const visible = perms.view_all === true
      ? liveFields(type)
      : liveFields(type).filter(([k]) => isObj(perms.view_fields) && Object.values(perms.view_fields).includes(k));
    const hits = visible.map(([, display]) => ({ display, kind: fieldKind(display) })).filter((h) => h.kind);
    if (!hits.length) continue;
    const worst = hits.reduce<Severity>((s, h) => (SEVERITY_RANK[KIND_SEVERITY[h.kind!]] > SEVERITY_RANK[s] ? KIND_SEVERITY[h.kind!] : s), "low");
    out.push({
      regra: "privacidade-everyone",
      gravidade: worst,
      titulo: `Tipo "${type.display ?? key}" expõe campos sensíveis a qualquer visitante`,
      onde: `user_types.${key}`,
      detalhe: `${hits.length} campo(s): ${hits.slice(0, 6).map((h) => `${h.display} (${h.kind})`).join(", ")}${perms.search_for === true ? " — e aceita busca" : ""}`,
      correcao: onlyEveryone
        ? "O tipo não tem regra de privacidade própria, e assim o Bubble o trata como público mesmo com \"everyone\" restrito: crie ao menos uma regra por papel."
        : "Em Data > Privacy, tire esses campos da regra \"everyone\" e crie regras por papel (Created By, permissão).",
    });
  }
}

/** Campos com nome de segredo guardados como texto comum. */
function auditSecretFields(design: Obj, out: SecurityFinding[]): void {
  for (const [key, type] of entries(design.user_types)) {
    for (const [, display, value] of liveFields(type)) {
      if (value !== "text" || fieldKind(display) !== "credential") continue;
      out.push({
        regra: "campo-segredo",
        gravidade: "medium",
        titulo: `Campo "${display}" parece guardar senha ou chave em texto`,
        onde: `user_types.${key}`,
        correcao: "Não guarde senha em campo de texto: use a autenticação do Bubble ou guarde só um hash, e proteja o campo nas regras de privacidade.",
      });
    }
  }
}

const RISKY_ACTION = /^(LogIn|SignUp|DeleteThing|DeleteListOfThings)$|password|senha/i;
const WRITE_ACTION = /^(NewThing|ChangeThing|ChangeListOfThings|DeleteThing|DeleteListOfThings|ScheduleAPIEvent|ScheduleAPIEventOnList|TriggerCustomEvent)$/;

/** Workflows de backend que respondem a qualquer um, sem autenticação. */
function auditPublicWorkflows(design: Obj, out: SecurityFinding[]): void {
  for (const [key, wf] of entries(design.api)) {
    const p = isObj(wf.properties) ? wf.properties : {};
    if (wf.type !== "APIEvent" || p.expose !== true || p.auth_unecessary !== true) continue;
    const actions = entries(wf.actions).map(([, a]) => String(a.type ?? ""));
    const risky = actions.filter((a) => RISKY_ACTION.test(a));
    const writes = actions.filter((a) => WRITE_ACTION.test(a));
    const ignore = p.ignore_privacy_rules === true;
    const gravidade: Severity = risky.length ? "critical" : writes.length || ignore ? "high" : "medium";
    out.push({
      regra: "workflow-publico",
      gravidade,
      titulo: `Workflow "${p.wf_name ?? key}" responde a qualquer um, sem autenticação`,
      onde: `api.${key}`,
      detalhe: [
        risky.length ? `ações sensíveis: ${[...new Set(risky)].join(", ")}` : "",
        writes.length ? `${writes.length} ação(ões) de escrita` : "",
        ignore ? "ignora as regras de privacidade" : "",
      ].filter(Boolean).join("; ") || "só leitura",
      correcao: "Desmarque \"This workflow can be run without authentication\" ou valide uma chave/assinatura no primeiro passo.",
    });
  }
}

const CREDENTIAL_KEY = /key|token|auth|secret|senha|password|bearer|client_?id/i;

/**
 * Amostra de requisição salva pelo "Detect data" (`raw_data`): fica no design e em todo
 * export. Acha senha, token e Authorization dentro dela sem devolver nenhum valor.
 */
function auditRawSamples(design: Obj, out: SecurityFinding[]): void {
  for (const [key, wf] of entries(design.api)) {
    const p = isObj(wf.properties) ? wf.properties : {};
    if (typeof p.raw_data !== "string" || !p.raw_data) continue;
    let sample: unknown;
    try {
      sample = JSON.parse(p.raw_data);
    } catch {
      sample = p.raw_data;
    }
    const hits = new Set<string>();
    const visit = (v: unknown, k = ""): void => {
      if (typeof v === "string") {
        if (v.trim() && CREDENTIAL_KEY.test(k) && !/^(content-length|cf-|cdn-|x-forwarded|postman-token|\$\$hashkey)/i.test(k)) hits.add(k);
        if (/\bbearer\s+\S{16,}/i.test(v)) hits.add(k || "texto");
      } else if (Array.isArray(v)) v.forEach((x) => visit(x, k));
      else if (isObj(v)) for (const [kk, x] of Object.entries(v)) visit(x, kk);
    };
    visit(sample);
    if (!hits.size) continue;
    out.push({
      regra: "amostra-com-credencial",
      gravidade: "high",
      titulo: `Amostra de requisição do workflow "${p.wf_name ?? key}" guarda credenciais`,
      onde: `api.${key}.properties.raw_data`,
      detalhe: `campos: ${[...hits].slice(0, 6).join(", ")} — visível a quem edita o app e em todo export`,
      correcao: "Troque as credenciais dessa amostra e refaça o \"Detect data\" com valores falsos (ou apague a amostra).",
    });
  }
}

/** Parâmetros do API Connector com nome de credencial, valor fixo e sem "Private". */
function auditApiConnector(design: Obj, out: SecurityFinding[]): void {
  const settings = isObj(design.settings) && isObj(design.settings.client_safe) ? design.settings.client_safe : {};
  for (const [, api] of entries(settings.apiconnector2)) {
    const apiName = String(api.human ?? "API sem nome");
    const visit = (v: unknown, where: string): void => {
      if (!isObj(v)) return;
      const value = v.value;
      if (typeof v.key === "string" && typeof value === "string" && value.trim() && CREDENTIAL_KEY.test(v.key) && v.private !== true) {
        out.push({
          regra: "api-connector-publico",
          gravidade: "high",
          titulo: `Parâmetro "${v.key}" do API Connector não está marcado como Private`,
          onde: where,
          detalhe: fingerprint(value),
          correcao: "Marque o parâmetro como Private no API Connector: sem isso o valor pode chegar ao navegador. Depois troque a credencial.",
        });
      }
      for (const [k, child] of Object.entries(v)) visit(child, k === "calls" ? where : isObj(child) && typeof child.name === "string" ? `API Connector "${apiName}" > ${child.name}` : where);
    };
    visit(api, `API Connector "${apiName}"`);
  }
}

/** Configurações do app: Swagger público e CSP permissiva. */
function auditSettings(design: Obj, out: SecurityFinding[]): void {
  const s = isObj(design.settings) && isObj(design.settings.client_safe) ? design.settings.client_safe : {};
  if (s.hide_swagger_api !== true && (s.exposes_get_api === true || s.exposes_wf_api === true)) {
    out.push({
      regra: "swagger-publico",
      gravidade: "medium",
      titulo: "Documentação Swagger da API está pública",
      onde: "settings.client_safe.hide_swagger_api",
      detalhe: "lista tipos, campos e workflows expostos para qualquer visitante",
      correcao: "Em Settings > API, desligue \"Enable Swagger documentation\" no app publicado.",
    });
  }
  const csp = String(s.custom_header_meta_tag_content ?? "");
  for (const [re, what, gravidade] of [
    [/\*\.trycloudflare\.com/, "libera *.trycloudflare.com (qualquer pessoa cria um túnel nesse domínio)", "medium"],
    [/'unsafe-eval'/, "permite 'unsafe-eval'", "low"],
  ] as Array<[RegExp, string, Severity]>) {
    if (!re.test(csp)) continue;
    out.push({
      regra: "csp-permissiva",
      gravidade,
      titulo: "Content-Security-Policy permissiva",
      onde: "settings.client_safe.custom_header_meta_tag_content",
      detalhe: what,
      correcao: "Liste só os domínios que o app usa de fato no ambiente publicado.",
    });
  }
}

const SENSITIVE_PAGE = /^(admin|acesso_admin|administrador|keys|secrets?|senha|config|reset_pw)$/i;

/** Páginas com nome de área restrita: precisam de checagem de acesso no carregamento. */
function auditSensitivePages(design: Obj, out: SecurityFinding[]): void {
  for (const [key, page] of entries(design.pages)) {
    const name = String(page.name ?? key);
    if (!SENSITIVE_PAGE.test(name)) continue;
    out.push({
      regra: "pagina-sensivel",
      gravidade: "info",
      titulo: `Página "${name}" parece área restrita`,
      onde: `pages.${key}`,
      correcao: "Confirme que um workflow \"Page is loaded\" redireciona quem não tem permissão, e que os dados dela também estão protegidos por privacidade.",
    });
  }
}

/** `settings.secure` guarda os valores Private no servidor: é o lugar certo, mas eles vão em todo export. */
function auditSecureSettings(secure: unknown, out: SecurityFinding[]): void {
  const found: SecurityFinding[] = [];
  scanSecrets(secure, "settings.secure", found, "server");
  if (!found.length) return;
  out.push({
    regra: "segredos-no-export",
    gravidade: "info",
    titulo: `${found.length} credencial(is) guardada(s) corretamente como Private`,
    onde: "settings.secure",
    detalhe: "ficam no servidor do Bubble, mas aparecem em texto no arquivo de export do design",
    correcao: "Trate cada export .bubble como segredo: permissão 600, fora do Git e apagado quando não for mais necessário.",
  });
}

/** Roda todas as regras e ordena da mais grave para a menos grave. */
export function auditDesign(design: unknown): SecurityFinding[] {
  if (!isObj(design)) return [];
  const out: SecurityFinding[] = [];
  auditPrivacy(design, out);
  auditSecretFields(design, out);
  auditPublicWorkflows(design, out);
  auditApiConnector(design, out);
  auditRawSamples(design, out);
  auditSettings(design, out);
  auditSensitivePages(design, out);
  for (const [section, label, exposure] of [
    ["pages", "página", "browser"],
    ["element_definitions", "elemento reutilizável", "browser"],
    ["api", "workflow de backend", "server"],
  ] as const) {
    for (const [key, node] of entries(design[section])) {
      const name = node.name ?? (isObj(node.properties) ? node.properties.wf_name : undefined) ?? key;
      scanSecrets(node, `${label} "${name}"`, out, exposure);
    }
  }
  const settings = isObj(design.settings) ? design.settings : {};
  scanSecrets(settings.client_safe, "settings.client_safe", out, "browser");
  auditSecureSettings(settings.secure, out);
  return out.sort((a, b) => SEVERITY_RANK[b.gravidade] - SEVERITY_RANK[a.gravidade]);
}

/** Contagem por gravidade e por regra, para o resumo da tool. */
export function summarizeFindings(findings: SecurityFinding[]) {
  const count = <K extends string>(key: (f: SecurityFinding) => K) =>
    findings.reduce<Record<string, number>>((acc, f) => ({ ...acc, [key(f)]: (acc[key(f)] ?? 0) + 1 }), {});
  return { total: findings.length, por_gravidade: count((f) => f.gravidade), por_regra: count((f) => f.regra) };
}
