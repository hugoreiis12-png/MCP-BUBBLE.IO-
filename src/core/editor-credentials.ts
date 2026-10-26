/**
 * Credenciais do editor Bubble com renovação automática.
 *
 * O editor exige o cookie da conta e o JWT do Firebase (`meta-firebase_workflow`),
 * que expira em ~1 h. Com o refresh token e a API key do Firebase da conta, o JWT
 * é renovado sozinho antes de expirar; os `Set-Cookie` que o editor devolver
 * atualizam o cookie. O estado vai para um arquivo (chmod 600) para sobreviver a
 * restarts do processo.
 */
import { createHash } from "node:crypto";
import { chmodSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { dirname } from "node:path";
import type { BridgeConfig } from "../config.js";
import type { FetchLike } from "./http.js";

const SECURETOKEN_URL = "https://securetoken.googleapis.com/v1/token";
/** A API key do Firebase do editor é restrita por referrer ao domínio da Bubble. */
const EDITOR_ORIGIN = "https://bubble.io";
/** Renova quando faltar menos que isto para o JWT expirar. */
export const REFRESH_MARGIN_MS = 5 * 60_000;
const AUTO_RENEW_INTERVAL_MS = 60_000;
const STATE_FILE_MODE = 0o600;

export interface EditorCredentialsOptions {
  /** Cookie da conta (`meta_live_u2main=…; meta_live_u2main.sig=…`). */
  cookie: string;
  firebaseToken?: string;
  /** Refresh token do Firebase da conta: sem ele (e a API key), não há renovação. */
  refreshToken?: string;
  apiKey?: string;
  /** Arquivo de estado das credenciais renovadas. Sem ele, a renovação vive só em memória. */
  stateFile?: string;
  fetch?: FetchLike;
  now?: () => number;
  log?: (msg: string) => void;
}

interface PersistedState {
  /** Impressão das credenciais do ambiente: se o operador trocar o .env, o estado antigo é descartado. */
  source: string;
  cookie: string;
  firebaseToken?: string;
  refreshToken?: string;
  savedAt: string;
}

/** Instante (ms) em que o JWT expira, lido do `exp` do payload. */
export function jwtExpiry(token: string | undefined): number | undefined {
  const payload = token?.split(".")[1];
  if (!payload) return undefined;
  try {
    const exp = JSON.parse(Buffer.from(payload, "base64url").toString("utf8")).exp;
    return typeof exp === "number" ? exp * 1000 : undefined;
  } catch {
    return undefined;
  }
}

/** Aplica `Set-Cookie` ao header Cookie — só nos cookies que já temos (não adota cookies de rastreio). */
export function mergeSetCookies(cookie: string, setCookies: string[]): string {
  const jar = new Map(parseCookiePairs(cookie));
  for (const header of setCookies) {
    const [pair = "", ...attrs] = header.split(";");
    const [name, value] = splitPair(pair);
    if (!name || !jar.has(name) || !value) continue;
    if (attrs.some((a) => /^\s*max-age\s*=\s*0\s*$/i.test(a))) continue;
    jar.set(name, value);
  }
  return [...jar].map(([k, v]) => `${k}=${v}`).join("; ");
}

function parseCookiePairs(cookie: string): Array<[string, string]> {
  return cookie
    .split(";")
    .map((p) => splitPair(p))
    .filter((p): p is [string, string] => !!p[0]);
}

function splitPair(pair: string): [string, string] {
  const i = pair.indexOf("=");
  if (i < 0) return ["", ""];
  return [pair.slice(0, i).trim(), pair.slice(i + 1).trim()];
}

function fingerprint(...parts: Array<string | undefined>): string {
  return createHash("sha256").update(parts.map((p) => p ?? "").join("\n")).digest("hex").slice(0, 16);
}

/** Credenciais do editor a partir da configuração; sem cookie da conta, não há editor. */
export function editorCredentialsFromConfig(cfg: BridgeConfig, log?: (msg: string) => void): EditorCredentials | undefined {
  if (!cfg.editorSession) return undefined;
  return new EditorCredentials({
    cookie: cfg.editorSession,
    firebaseToken: cfg.editorFirebaseToken,
    refreshToken: cfg.editorFirebaseRefreshToken,
    apiKey: cfg.editorFirebaseApiKey,
    stateFile: cfg.editorCredentialsFile,
    log,
  });
}

export class EditorCredentials {
  private cookieValue: string;
  private idToken?: string;
  private refreshToken?: string;
  private readonly apiKey?: string;
  private readonly stateFile?: string;
  private readonly source: string;
  private readonly doFetch: FetchLike;
  private readonly now: () => number;
  private readonly log: (msg: string) => void;
  private inflight?: Promise<void>;

  constructor(opts: EditorCredentialsOptions) {
    this.cookieValue = opts.cookie;
    this.idToken = opts.firebaseToken;
    this.refreshToken = opts.refreshToken;
    this.apiKey = opts.apiKey;
    this.stateFile = opts.stateFile;
    this.source = fingerprint(opts.cookie, opts.firebaseToken, opts.refreshToken);
    this.doFetch = opts.fetch ?? (globalThis.fetch as FetchLike);
    this.now = opts.now ?? Date.now;
    this.log = opts.log ?? (() => undefined);
    this.loadState();
  }

  get cookie(): string {
    return this.cookieValue;
  }

  get firebaseToken(): string | undefined {
    return this.idToken;
  }

  /** Há como renovar o JWT sem intervenção humana? */
  get canRenew(): boolean {
    return !!(this.refreshToken && this.apiKey);
  }

  /** Garante um JWT válido por mais que a margem; renova se preciso (uma renovação por vez). */
  async ensureFresh(): Promise<void> {
    if (!this.canRenew) return;
    const exp = jwtExpiry(this.idToken);
    if (exp !== undefined && exp - this.now() > REFRESH_MARGIN_MS) return;
    this.inflight ??= this.renew().finally(() => {
      this.inflight = undefined;
    });
    try {
      await this.inflight;
    } catch (err) {
      // Token atual ainda válido: segue com ele e tenta de novo na próxima chamada.
      if (exp !== undefined && exp > this.now()) return this.log(`renovação adiada: ${(err as Error).message}`);
      throw err;
    }
  }

  /** Embrulha o fetch para absorver `Set-Cookie` das respostas do editor. */
  wrapFetch(inner: FetchLike): FetchLike {
    return async (input, init) => {
      const res = await inner(input, init);
      this.absorbCookies(res.headers);
      return res;
    };
  }

  /** Renova em segundo plano a cada minuto. Devolve a função que para o timer. */
  startAutoRenew(intervalMs = AUTO_RENEW_INTERVAL_MS): () => void {
    if (!this.canRenew) return () => undefined;
    const tick = () => this.ensureFresh().catch((err) => this.log(`renovação do editor falhou: ${(err as Error).message}`));
    void tick();
    const timer = setInterval(tick, intervalMs);
    timer.unref();
    return () => clearInterval(timer);
  }

  /** Estado seguro para logs/diagnóstico — nunca os valores. */
  status(): Record<string, unknown> {
    const exp = jwtExpiry(this.idToken);
    return {
      renovacao: this.canRenew ? "automática" : "manual — defina BUBBLE_EDITOR_FIREBASE_REFRESH_TOKEN e BUBBLE_EDITOR_FIREBASE_API_KEY",
      firebaseExpira: exp ? new Date(exp).toISOString() : "desconhecido",
      estado: this.stateFile ?? "só em memória",
    };
  }

  private async renew(): Promise<void> {
    const res = await this.doFetch(`${SECURETOKEN_URL}?key=${encodeURIComponent(this.apiKey!)}`, {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded", Origin: EDITOR_ORIGIN, Referer: `${EDITOR_ORIGIN}/` },
      body: new URLSearchParams({ grant_type: "refresh_token", refresh_token: this.refreshToken! }).toString(),
      signal: AbortSignal.timeout(15_000),
    });
    const body = (await res.json().catch(() => ({}))) as { id_token?: string; refresh_token?: string; error?: { message?: string } };
    if (!res.ok || !body.id_token) {
      throw new Error(
        `Firebase recusou o refresh token (HTTP ${res.status}: ${body.error?.message ?? "sem id_token"}) — ` +
          "gere um novo no navegador (docs/credenciais-editor.md)",
      );
    }
    this.idToken = body.id_token;
    if (body.refresh_token) this.refreshToken = body.refresh_token;
    this.saveState();
    this.log(`token do editor renovado; expira em ${new Date(jwtExpiry(this.idToken) ?? 0).toISOString()}`);
  }

  private absorbCookies(headers: Headers): void {
    const list = headers.getSetCookie?.() ?? [];
    if (!list.length) return;
    const next = mergeSetCookies(this.cookieValue, list);
    if (next === this.cookieValue) return;
    this.cookieValue = next;
    this.saveState();
    this.log("cookie da sessão do editor renovado pelo servidor");
  }

  private loadState(): void {
    if (!this.stateFile) return;
    let state: PersistedState;
    try {
      state = JSON.parse(readFileSync(this.stateFile, "utf8")) as PersistedState;
    } catch {
      return;
    }
    if (state.source !== this.source) return;
    this.cookieValue = state.cookie;
    this.idToken = state.firebaseToken ?? this.idToken;
    this.refreshToken = state.refreshToken ?? this.refreshToken;
  }

  private saveState(): void {
    if (!this.stateFile) return;
    const state: PersistedState = {
      source: this.source,
      cookie: this.cookieValue,
      firebaseToken: this.idToken,
      refreshToken: this.refreshToken,
      savedAt: new Date(this.now()).toISOString(),
    };
    try {
      mkdirSync(dirname(this.stateFile), { recursive: true });
      const tmp = `${this.stateFile}.tmp`;
      writeFileSync(tmp, JSON.stringify(state), { mode: STATE_FILE_MODE });
      renameSync(tmp, this.stateFile);
      chmodSync(this.stateFile, STATE_FILE_MODE);
    } catch (err) {
      this.log(`não foi possível gravar ${this.stateFile}: ${(err as Error).message}`);
    }
  }
}
