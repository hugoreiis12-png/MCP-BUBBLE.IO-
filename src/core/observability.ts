import { readdir, stat } from "node:fs/promises";
import { join, resolve } from "node:path";
import type { WorkloadDay, WorkloadTag } from "./editor.js";

/** Resumo do consumo diário de WU: totais, média, pico e dias fora da curva. */
export interface DailySummary {
  dias: number;
  total_test: number;
  total_live: number;
  media_live_dia: number;
  pico: { data: string; live: number } | null;
  /** Dias com consumo live acima de média + 2 desvios padrão. */
  picos_anormais: Array<{ data: string; live: number; vezes_a_media: number }>;
  serie: Array<{ data: string; test: number; live: number }>;
}

const round = (n: number) => Math.round(n * 100) / 100;

/** Junta as plataformas (web, unknown...) de cada dia e acha os picos anormais. */
export function summarizeDaily(rows: WorkloadDay[]): DailySummary {
  const byDay = new Map<string, { test: number; live: number }>();
  for (const r of rows) {
    const day = String(r.date).slice(0, 10);
    const acc = byDay.get(day) ?? { test: 0, live: 0 };
    acc.test += Number(r.test_workload_used) || 0;
    acc.live += Number(r.live_workload_used) || 0;
    byDay.set(day, acc);
  }
  const serie = [...byDay].sort(([a], [b]) => a.localeCompare(b)).map(([data, v]) => ({ data, test: round(v.test), live: round(v.live) }));
  const lives = serie.map((d) => d.live);
  const mean = lives.length ? lives.reduce((a, b) => a + b, 0) / lives.length : 0;
  const sd = Math.sqrt(lives.reduce((a, b) => a + (b - mean) ** 2, 0) / (lives.length || 1));
  const pico = serie.reduce<DailySummary["pico"]>((best, d) => (!best || d.live > best.live ? { data: d.data, live: d.live } : best), null);
  return {
    dias: serie.length,
    total_test: round(serie.reduce((a, d) => a + d.test, 0)),
    total_live: round(serie.reduce((a, d) => a + d.live, 0)),
    media_live_dia: round(mean),
    pico,
    picos_anormais: sd > 0
      ? serie.filter((d) => d.live > mean + 2 * sd).map((d) => ({ data: d.data, live: d.live, vezes_a_media: round(d.live / mean) }))
      : [],
    serie,
  };
}

/** Nome e postura de segurança de um workflow de backend, pelo id do design. */
export interface WorkflowInfo {
  nome: string;
  publico: boolean;
  ignora_privacidade: boolean;
}

type Obj = Record<string, unknown>;
const isObj = (v: unknown): v is Obj => !!v && typeof v === "object" && !Array.isArray(v);

/** Índice id → workflow de backend, a partir do export `.bubble` (chave do nó e id). */
export function backendWorkflowIndex(design: unknown): Map<string, WorkflowInfo> {
  const index = new Map<string, WorkflowInfo>();
  const api = isObj(design) && isObj(design.api) ? design.api : {};
  for (const [key, node] of Object.entries(api)) {
    if (!isObj(node)) continue;
    const props = isObj(node.properties) ? node.properties : {};
    const info: WorkflowInfo = {
      nome: String(props.wf_name ?? node.name ?? key),
      publico: props.expose === true && props.auth_unecessary === true,
      ignora_privacidade: props.ignore_privacy_rules === true,
    };
    index.set(key, info);
    if (typeof node.id === "string") index.set(node.id, info);
  }
  return index;
}

export interface RankedTag extends WorkloadTag {
  /** Fatia do total do nível, em %. */
  participacao: number;
  workflow?: WorkflowInfo;
}

/** Ordena por consumo, calcula a participação e resolve ids de workflow quando houver índice. */
export function rankBreakdown(rows: WorkloadTag[], names?: Map<string, WorkflowInfo>): RankedTag[] {
  const total = rows.reduce((a, r) => a + (Number(r.workload_used) || 0), 0);
  return [...rows]
    .sort((a, b) => b.workload_used - a.workload_used)
    .map((r) => {
      const workflow = names?.get(r.tag);
      return {
        ...r,
        workload_used: round(r.workload_used),
        participacao: total ? round((r.workload_used / total) * 100) : 0,
        ...(workflow ? { workflow } : {}),
      };
    });
}

/** Export `.bubble` mais recente do app em `exportDir/design`, se houver. */
export async function latestDesignExport(exportDir: string, appId: string): Promise<string | undefined> {
  const dir = resolve(exportDir, "design");
  let files: string[];
  try {
    files = (await readdir(dir)).filter((f) => f.startsWith(`${appId}-`) && f.endsWith(".bubble"));
  } catch {
    return undefined;
  }
  const dated = await Promise.all(files.map(async (f) => ({ f, t: (await stat(join(dir, f))).mtimeMs })));
  const newest = dated.sort((a, b) => b.t - a.t)[0];
  return newest ? join(dir, newest.f) : undefined;
}

/** Filtro do log de auditoria da bridge. */
export interface AuditFilter {
  tool?: string;
  ok?: boolean;
  env?: string;
  /** ISO 8601: só entradas a partir deste instante. */
  since?: string;
  minMs?: number;
  limit?: number;
}

interface AuditLine {
  ts: string;
  tool: string;
  env: string;
  ok: boolean;
  ms: number;
  [k: string]: unknown;
}

const percentile = (sorted: number[], p: number) => sorted[Math.min(sorted.length - 1, Math.floor((p / 100) * sorted.length))] ?? 0;

/** Filtra o JSONL de auditoria e agrega chamadas, erros e latência (p50/p95) por tool. */
export function queryAudit(jsonl: string, filter: AuditFilter = {}) {
  const all: AuditLine[] = [];
  for (const line of jsonl.split("\n")) {
    if (!line.trim()) continue;
    try {
      all.push(JSON.parse(line) as AuditLine);
    } catch {
      // linha corrompida (gravação interrompida): ignora em vez de falhar a consulta
    }
  }
  const since = filter.since ? Date.parse(filter.since) : undefined;
  const matched = all.filter(
    (e) =>
      (!filter.tool || e.tool === filter.tool) &&
      (filter.ok === undefined || e.ok === filter.ok) &&
      (!filter.env || e.env === filter.env) &&
      (since === undefined || Date.parse(e.ts) >= since) &&
      (filter.minMs === undefined || e.ms >= filter.minMs),
  );
  const groups = new Map<string, AuditLine[]>();
  for (const e of matched) groups.set(e.tool, [...(groups.get(e.tool) ?? []), e]);
  const por_tool = [...groups]
    .map(([tool, es]) => {
      const ms = es.map((e) => e.ms).sort((a, b) => a - b);
      return { tool, chamadas: es.length, erros: es.filter((e) => !e.ok).length, p50_ms: percentile(ms, 50), p95_ms: percentile(ms, 95), max_ms: ms.at(-1) ?? 0 };
    })
    .sort((a, b) => b.chamadas - a.chamadas);
  return { total: all.length, filtradas: matched.length, por_tool, results: matched.slice(-(filter.limit ?? 20)) };
}
