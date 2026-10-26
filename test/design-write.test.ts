import { describe, expect, it } from "vitest";
import {
  buildApiWorkflowNodes,
  buildElementNode,
  buildPageNode,
  buildPageWorkflowNode,
  sanitizePageName,
  textValue,
} from "../src/core/design-write.js";
import { shrinkObject, shrinkPath } from "../src/core/editor.js";

describe("sanitizePageName", () => {
  it("sanitiza como o editor (minúsculas, underscore, sem acento)", () => {
    expect(sanitizePageName("Minha Página 2")).toBe("minha_pagina_2");
    expect(sanitizePageName("Dashboard RH")).toBe("dashboard_rh");
  });

  it("recusa nome que vira vazio ou começa com dígito", () => {
    expect(() => sanitizePageName("///")).toThrow(/inválido/);
    expect(() => sanitizePageName("123")).toThrow(/inválido/);
  });
});

describe("buildPageNode", () => {
  it("monta o nó de página no formato do editor + índices", () => {
    const built = buildPageNode({ name: "Dashboard RH", title: "Dashboard" }, ["bTest1"]);
    expect(built.path).toBe("pages.bTest1");
    expect(built.node).toMatchObject({
      type: "Page",
      id: "bTest1",
      name: "Dashboard RH",
      properties: expect.objectContaining({
        width: 1080,
        height: 767,
        fixed_width: true,
        new_responsive: true,
        element_version: 5,
        title: textValue("Dashboard"),
      }),
      elements: {},
    });
    expect(built.indexChanges).toEqual([
      { path: "_index.id_to_path.bTest1", value: "pages.bTest1" },
      { path: "_index.page_name_to_id.dashboard_rh", value: "bTest1" },
      { path: "_index.page_name_to_path.dashboard_rh", value: "pages.bTest1" },
    ]);
  });

  it("encolhe o nó e os índices exatamente como o editor grava", () => {
    const built = buildPageNode({ name: "Nova Pagina" }, ["bTest1"]);
    const shrunk = shrinkObject(built.node) as Record<string, unknown>;
    // properties → %p, type → %x, name → %nm, elements → %el; id não encolhe
    expect(Object.keys(shrunk)).toEqual(["%p", "%x", "id", "%nm", "%el"]);
    expect(shrunk).toMatchObject({ "%x": "Page", id: "bTest1", "%nm": "Nova Pagina" });
    const indexPath = shrinkPath(built.indexChanges[0]!.path);
    expect(indexPath).toBe("_index.id_to_path.bTest1");
  });

  it("aloca ids para elementos de raiz na criação", () => {
    const built = buildPageNode(
      {
        name: "tela",
        elements: [
          { type: "Text", content: "Olá", width: 200, height: 40 },
          { type: "Group", children: [{ type: "Button", content: "Clique" }] },
        ],
      },
      ["bP1", "bP2", "bP3", "bP4"],
    );
    expect(built.ids).toEqual(["bP1", "bP2", "bP3", "bP4"]);
    const elements = built.node.elements as Record<string, Record<string, unknown>>;
    expect(Object.keys(elements)).toEqual(["bP2", "bP3"]);
    expect(elements.bP2).toMatchObject({ type: "Text", properties: { text: textValue("Olá") } });
    // o Group (bP3) carrega o Button (bP4) com current_parent
    expect(elements.bP3!).toMatchObject({ type: "Group" });
    const groupElements = elements.bP3!.elements as Record<string, Record<string, unknown>>;
    expect(groupElements.bP4).toMatchObject({ type: "Button", current_parent: "bP3" });
  });
});

describe("buildElementNode", () => {
  it("monta elemento com conteúdo e propriedades cruas", () => {
    const built = buildElementNode(
      { type: "HTML", content: "<p>oi</p>", properties: { html_igHeight: 100 } },
      ["bE1"],
      3,
    );
    expect(built.node).toMatchObject({
      type: "HTML",
      id: "bE1",
      properties: { html: textValue("<p>oi</p>"), top: 0, left: 0, zindex: 3, html_igHeight: 100 },
      default_name: "HTML A",
    });
  });
});

describe("buildApiWorkflowNodes", () => {
  it("monta o par APIEvent + CustomEvent com o TriggerCustomEvent ligando os dois", () => {
    const built = buildApiWorkflowNodes(
      {
        name: "importar_notas",
        displayName: "Importação de Notas",
        expose: true,
        authUnecessary: false,
        params: [{ name: "chave", type: "text" }],
        actions: [{ type: "NewThing", properties: { thing_type: "custom.nota" } }],
      },
      ["bW1", "bW2", "bW3", "bW4"],
    );
    const [api, ce] = built;
    expect(api!.path).toBe("api.bW1");
    expect(api!.node).toMatchObject({
      type: "APIEvent",
      id: "bW1",
      properties: {
        wf_name: "importar_notas",
        expose: true,
        auth_unecessary: false,
        ignore_privacy_rules: false,
        parameters: { "0": { key: "chave", value: "text" } },
      },
      actions: {
        "0": {
          type: "TriggerCustomEvent",
          properties: { custom_event: "bW2", arguments: { "0": { param_id: "chave" } } },
        },
      },
    });
    expect(ce!.path).toBe("api.bW2");
    expect(ce!.node).toMatchObject({
      type: "CustomEvent",
      id: "bW2",
      name: "Importação de Notas",
      properties: { event_name: "Importação de Notas", parameters: { "0": { param_id: "chave", btype_id: "text" } } },
      actions: { "0": { type: "NewThing", id: "bW4", properties: { thing_type: "custom.nota" } } },
    });
    // índices dos dois nós
    expect(api!.indexChanges).toEqual([{ path: "_index.id_to_path.bW1", value: "api.bW1" }]);
    expect(ce!.indexChanges).toEqual([{ path: "_index.id_to_path.bW2", value: "api.bW2" }]);
  });
});

describe("buildPageWorkflowNode", () => {
  it("monta o evento de página com element_id e actions", () => {
    const built = buildPageWorkflowNode(
      {
        pageId: "bP1",
        event: "ButtonClicked",
        elementId: "bE9",
        actions: [{ type: "ShowElement", properties: { element_id: "bE8" } }],
      },
      ["bW1", "bW2"],
    );
    expect(built.path).toBe("pages.bP1.workflows.bW1");
    expect(built.node).toEqual({
      properties: { element_id: "bE9" },
      type: "ButtonClicked",
      id: "bW1",
      actions: { "0": { properties: { element_id: "bE8" }, type: "ShowElement", id: "bW2" } },
    });
  });
});
