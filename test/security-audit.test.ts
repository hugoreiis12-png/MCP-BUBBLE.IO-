import { describe, expect, it } from "vitest";
import { auditDesign, fingerprint, summarizeFindings } from "../src/core/security-audit.js";

const JWT = "eyJhbGciOiJIUzI1NiJ9.eyJzdWIiOiJhYmMxMjM0NSJ9.c2lnbmF0dXJlMTIzNDU2";
// Chave falsa montada em tempo de execução: o marcador literal dispararia o scanner de segredos do commit.
const PEM = ["PRIVATE", "KEY"].join(" ");
const PRIVATE_KEY = `-----BEGIN ${PEM}-----\nMIIEvQIBADANBg\n-----END ${PEM}-----`;
const AUTH = "Bearer segredo-do-fornecedor-123";

/** Design mínimo com um caso de cada regra (e um caso que não deve disparar). */
const design = {
  user_types: {
    cliente: {
      display: "cliente",
      fields: {
        cpf_text: { display: "cpf", value: "text" },
        senha_text: { display: "senha", value: "text" },
        antigo_text: { display: "token - deleted", value: "text" },
      },
      privacy_role: { everyone: { permissions: { view_all: true, search_for: true } }, dono: { permissions: { view_all: true } } },
    },
    log_acesso: {
      display: "log_acesso",
      fields: { email_text: { display: "email", value: "text" } },
      // Só "everyone", e fechado: no Bubble isso continua público.
      privacy_role: { everyone: { permissions: { view_all: false, search_for: false } } },
    },
    produto: {
      display: "produto",
      fields: { preco_number: { display: "preço", value: "number" } },
      privacy_role: { everyone: { permissions: { view_all: true } } },
    },
  },
  api: {
    a1: { type: "APIEvent", properties: { wf_name: "trocar_senha", expose: true, auth_unecessary: true }, actions: { 0: { type: "LogIn" } } },
    a2: { type: "APIEvent", properties: { wf_name: "listar", expose: true, auth_unecessary: true }, actions: { 0: { type: "APIReturnData" } } },
    a3: { type: "APIEvent", properties: { wf_name: "interno", expose: true, auth_unecessary: false }, actions: { 0: { type: "NewThing" } } },
    a4: { type: "APIEvent", properties: { wf_name: "cobrar" }, actions: { 0: { properties: { header: JWT } } } },
    a5: {
      type: "APIEvent",
      properties: {
        wf_name: "login",
        raw_data: JSON.stringify({ body: { email: "a@b.com", Senha: "senha-real-1" }, headers: { authorization: AUTH, "content-length": "49", "postman-token": "b0bf305a-b0c2-4212-b82a-7d807d2424de" } }),
      },
    },
    a6: { type: "APIEvent", properties: { wf_name: "ok", raw_data: JSON.stringify({ inicio: 1, filial: "1,2" }) } },
  },
  pages: {
    p1: { name: "logistica", workflows: { w: { actions: { 0: { properties: { chave: PRIVATE_KEY } } } } } },
    p2: { name: "admin" },
  },
  settings: {
    client_safe: {
      hide_swagger_api: false,
      exposes_get_api: true,
      custom_header_meta_tag_content: "connect-src https://*.trycloudflare.com",
      apiconnector2: {
        x: { human: "fornecedor", calls: { c: { name: "consulta", headers: { h: { key: "Authorization", value: AUTH, private: false } } } } },
        y: { human: "seguro", calls: { c: { name: "ok", headers: { h: { key: "Authorization", private: true } } } } },
      },
    },
    secure: { apiconnector2: { y: { calls: { c: { headers: { h: { value: "sk_live_" + "a".repeat(24) } } } } } } },
  },
};

describe("auditoria de segurança do design", () => {
  const findings = auditDesign(design);
  const by = (regra: string) => findings.filter((f) => f.regra === regra);

  it("acha cada classe de problema com a gravidade esperada", () => {
    expect(by("privacidade-everyone").map((f) => [f.onde, f.gravidade])).toEqual([
      ["user_types.cliente", "critical"],
      ["user_types.log_acesso", "high"],
    ]);
    expect(by("campo-segredo").map((f) => f.titulo)).toEqual(['Campo "senha" parece guardar senha ou chave em texto']);
    expect(by("workflow-publico").map((f) => [f.onde, f.gravidade])).toEqual([["api.a1", "critical"], ["api.a2", "medium"]]);
    expect(by("api-connector-publico").map((f) => f.onde)).toEqual(['API Connector "fornecedor" > consulta']);
    expect(by("swagger-publico")).toHaveLength(1);
    expect(by("csp-permissiva")).toHaveLength(1);
    expect(by("pagina-sensivel").map((f) => f.onde)).toEqual(["pages.p2"]);
    expect(by("amostra-com-credencial").map((f) => [f.onde, f.detalhe?.split(" —")[0]])).toEqual([
      ["api.a5.properties.raw_data", "campos: Senha, authorization"],
    ]);
  });

  it("separa segredo que vai ao navegador do que fica no servidor", () => {
    const secrets = by("segredo-embutido");
    expect(secrets.find((f) => f.onde === 'página "logistica"')?.gravidade).toBe("critical");
    expect(secrets.find((f) => f.onde === 'workflow de backend "cobrar"')?.gravidade).toBe("medium");
    // Valor Private no settings.secure é o lugar certo: vira um único aviso informativo.
    expect(by("segredos-no-export").map((f) => f.gravidade)).toEqual(["info"]);
  });

  it("nunca devolve o valor de um segredo, só a impressão digital", () => {
    const out = JSON.stringify(findings);
    for (const secret of [JWT, PRIVATE_KEY, AUTH, "sk_live_", "senha-real-1"]) expect(out).not.toContain(secret);
    expect(out).toContain(fingerprint(AUTH));
  });

  it("ordena da mais grave para a menos grave e resume as contagens", () => {
    expect(findings[0]!.gravidade).toBe("critical");
    expect(findings.at(-1)!.gravidade).toBe("info");
    expect(summarizeFindings(findings).total).toBe(findings.length);
  });

  it("aceita entrada que não é um design", () => {
    expect(auditDesign(null)).toEqual([]);
    expect(auditDesign({})).toEqual([]);
  });
});
