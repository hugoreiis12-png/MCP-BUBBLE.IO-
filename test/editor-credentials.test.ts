import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { EditorCredentials, REFRESH_MARGIN_MS, jwtExpiry, mergeSetCookies } from "../src/core/editor-credentials.js";
import { BubbleEditorSession } from "../src/core/editor.js";
import type { FetchLike } from "../src/core/http.js";

const NOW = Date.parse("2026-10-26T12:00:00Z");
const COOKIE = "meta_live_u2main=bus|1; meta_live_u2main.sig=abc";

function jwt(expMs: number, tag = "x"): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "RS256" })}.${enc({ exp: Math.floor(expMs / 1000), tag })}.sig`;
}

function securetoken(idToken: string, calls: Array<{ url: string; init?: RequestInit }>, status = 200): FetchLike {
  return async (url, init) => {
    calls.push({ url, init });
    const body = status === 200 ? { id_token: idToken, refresh_token: "rt-2" } : { error: { message: "TOKEN_EXPIRED" } };
    return new Response(JSON.stringify(body), { status });
  };
}

describe("jwtExpiry / mergeSetCookies", () => {
  it("lê o exp do JWT e ignora token malformado", () => {
    expect(jwtExpiry(jwt(NOW))).toBe(NOW);
    expect(jwtExpiry("nao-e-jwt")).toBeUndefined();
  });

  it("atualiza só os cookies que já temos e ignora remoção", () => {
    const merged = mergeSetCookies(COOKIE, [
      "meta_live_u2main=bus|2; Path=/; HttpOnly",
      "_ga=tracker; Path=/",
      "meta_live_u2main.sig=; Max-Age=0",
    ]);
    expect(merged).toBe("meta_live_u2main=bus|2; meta_live_u2main.sig=abc");
  });
});

describe("EditorCredentials", () => {
  it("renova quando o JWT está dentro da margem e envia o refresh token", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const fresh = jwt(NOW + 3_600_000, "novo");
    const creds = new EditorCredentials({
      cookie: COOKIE, firebaseToken: jwt(NOW + REFRESH_MARGIN_MS - 1), refreshToken: "rt-1", apiKey: "AIzaTest",
      fetch: securetoken(fresh, calls), now: () => NOW,
    });
    await creds.ensureFresh();
    expect(creds.firebaseToken).toBe(fresh);
    expect(calls[0]!.url).toContain("key=AIzaTest");
    expect(String(calls[0]!.init?.body)).toContain("refresh_token=rt-1");
  });

  it("não renova token ainda folgado nem sem refresh token", async () => {
    const calls: Array<{ url: string; init?: RequestInit }> = [];
    const ok = new EditorCredentials({ cookie: COOKIE, firebaseToken: jwt(NOW + 3_600_000), refreshToken: "rt", apiKey: "k", fetch: securetoken("x", calls), now: () => NOW });
    await ok.ensureFresh();
    const manual = new EditorCredentials({ cookie: COOKIE, firebaseToken: jwt(NOW - 1), fetch: securetoken("x", calls), now: () => NOW });
    await manual.ensureFresh();
    expect(calls).toHaveLength(0);
    expect(manual.canRenew).toBe(false);
  });

  it("falha com mensagem acionável quando o token já expirou e a renovação é recusada", async () => {
    const creds = new EditorCredentials({ cookie: COOKIE, firebaseToken: jwt(NOW - 1), refreshToken: "rt", apiKey: "k", fetch: securetoken("x", [], 400), now: () => NOW });
    await expect(creds.ensureFresh()).rejects.toThrow(/TOKEN_EXPIRED.*novo no navegador/);
  });

  it("segue com o token atual se a renovação falhar antes de ele expirar", async () => {
    const current = jwt(NOW + 60_000);
    const creds = new EditorCredentials({ cookie: COOKIE, firebaseToken: current, refreshToken: "rt", apiKey: "k", fetch: securetoken("x", [], 503), now: () => NOW });
    await creds.ensureFresh();
    expect(creds.firebaseToken).toBe(current);
  });

  it("persiste o estado renovado (chmod 600) e o recarrega no próximo processo", async () => {
    const stateFile = join(mkdtempSync(join(tmpdir(), "creds-")), "editor.json");
    const fresh = jwt(NOW + 3_600_000, "persistido");
    const base = { cookie: COOKIE, firebaseToken: jwt(NOW - 1), refreshToken: "rt-1", apiKey: "k", stateFile, now: () => NOW };
    await new EditorCredentials({ ...base, fetch: securetoken(fresh, []) }).ensureFresh();
    expect(JSON.parse(readFileSync(stateFile, "utf8")).refreshToken).toBe("rt-2");
    if (process.platform !== "win32") expect(statSync(stateFile).mode & 0o777).toBe(0o600);
    expect(new EditorCredentials(base).firebaseToken).toBe(fresh);
  });

  it("descarta o estado salvo quando o operador troca as credenciais do ambiente", async () => {
    const stateFile = join(mkdtempSync(join(tmpdir(), "creds-")), "editor.json");
    const base = { cookie: COOKIE, firebaseToken: jwt(NOW - 1), refreshToken: "rt-1", apiKey: "k", stateFile, now: () => NOW };
    await new EditorCredentials({ ...base, fetch: securetoken(jwt(NOW + 3_600_000), []) }).ensureFresh();
    const replaced = jwt(NOW + 7_200_000, "do-env");
    expect(new EditorCredentials({ ...base, firebaseToken: replaced, refreshToken: "rt-novo" }).firebaseToken).toBe(replaced);
  });
});

describe("BubbleEditorSession com credenciais renováveis", () => {
  it("renova antes da chamada, manda o JWT novo e absorve o Set-Cookie da resposta", async () => {
    const fresh = jwt(NOW + 3_600_000, "novo");
    const seen: Record<string, string>[] = [];
    const fetchImpl: FetchLike = async (url, init) => {
      if (url.startsWith("https://securetoken.googleapis.com")) return new Response(JSON.stringify({ id_token: fresh }), { status: 200 });
      seen.push(init?.headers as Record<string, string>);
      const headers = new Headers({ "set-cookie": "meta_live_u2main=bus|rotacionado; Path=/" });
      return new Response(JSON.stringify({ last_change: "1", data: [{ data: { a: 1 } }] }), { status: 200, headers });
    };
    const credentials = new EditorCredentials({ cookie: COOKIE, firebaseToken: jwt(NOW - 1), refreshToken: "rt", apiKey: "k", fetch: fetchImpl, now: () => NOW });
    const session = new BubbleEditorSession({
      session: "ignorado", credentials, appId: "comprover", appVersion: "test", base: "https://scheduled.bubble.io", http: { fetch: fetchImpl },
    });
    await session.readDesign(["settings"]);
    await session.readDesign(["settings"]);
    expect(seen[0]!["meta-firebase_workflow"]).toBe(fresh);
    expect(seen[1]!.Cookie).toBe("meta_live_u2main=bus|rotacionado; meta_live_u2main.sig=abc");
  });
});
