/**
 * Construtores de nós de design — páginas, elementos, workflows (de página e
 * de backend) — no formato que o editor do Bubble grava.
 *
 * Fonte da verdade: o `.bubble` exportado do app real (2026-10-25, app
 * `comprover`) cruzado com o bundle do editor (`lib-browser/lang/elements/
 * new_element_raw.js`, `Page.get_new_raw`, `changes/CreateElement`,
 * `lib-browser/lang/workflow*`). Tudo aqui é formato observado, não adivinhado.
 *
 * Os ids dos nós vêm de `allocateIds()` (mesmo protocolo do editor) — os
 * builders recebem os ids prontos e só montam o objeto.
 */

import type { EditorChange } from "./editor.js";

/** Sanitiza nome de página como o editor faz (chave de `page_name_to_id`). */
export function sanitizePageName(name: string): string {
  const s = name
    .toLowerCase()
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9_]+/g, "_")
    .replace(/^_+|_+$/g, "")
    .replace(/_{2,}/g, "_");
  if (!s || /^[0-9]/.test(s)) throw new Error(`Nome de página inválido após sanitizar: "${name}" → "${s}"`);
  return s;
}

/** Valor de texto estático no formato do editor (TextExpression com entries). */
export function textValue(text: string): unknown {
  return { entries: { "0": text }, type: "TextExpression" };
}

export interface ElementSpec {
  /** Tipo do elemento como o editor nomeia: Text, Group, Button, Input, HTML, Image, Alert, Icon, Link, Shape, Popup, FloatingGroup, RepeatingGroup… */
  type: string;
  /** Nome de exibição (o `name` do nó; sem ele o editor mostra o default). */
  name?: string;
  top?: number;
  left?: number;
  width?: number;
  height?: number;
  /** Conteúdo estático: texto (Text/Button), html (HTML), src (Image). */
  content?: string;
  /** Sobrescreve/acrescenta propriedades cruas do elemento. */
  properties?: Record<string, unknown>;
  /** Elementos filhos (apenas para containers: Group, FloatingGroup, Popup…). */
  children?: ElementSpec[];
}

/** Tipos que aceitam filhos (recebem `elements: {}` mesmo vazio). */
const CONTAINER_TYPES = new Set(["Group", "FloatingGroup", "Popup", "GroupFocus", "RepeatingGroup", "Page"]);

/** Propriedades de conteúdo por tipo (o que o `content` preenche). */
const CONTENT_KEY: Record<string, string> = {
  Text: "text",
  Button: "text",
  HTML: "html",
  Image: "src",
  Alert: "content",
  Link: "text",
  Icon: "icon",
};

export interface BuiltElement {
  node: Record<string, unknown>;
  /** Quantos ids o builder consumiu (o próprio nó + filhos). */
  idsUsed: number;
}

/** Monta o nó cru de um elemento no formato do editor. */
export function buildElementNode(spec: ElementSpec, ids: string[], zindex = 1): BuiltElement {
  const id = ids[0];
  if (!id) throw new Error("sem id disponível para o elemento");
  const properties: Record<string, unknown> = {
    top: spec.top ?? 0,
    left: spec.left ?? 0,
    width: spec.width ?? 100,
    height: spec.height ?? 32,
    zindex,
  };
  const contentKey = CONTENT_KEY[spec.type];
  if (spec.content !== undefined && contentKey) {
    properties[contentKey] = textValue(spec.content);
  }
  Object.assign(properties, spec.properties ?? {});
  const node: Record<string, unknown> = {
    properties,
    type: spec.type,
    id,
    default_name: `${spec.type} A`,
  };
  if (spec.name) node.name = spec.name;
  if (CONTAINER_TYPES.has(spec.type)) {
    const children = spec.children ?? [];
    const elements: Record<string, unknown> = {};
    let used = 1;
    for (let i = 0; i < children.length; i++) {
      const child = buildElementNode(children[i]!, ids.slice(used), zindex + 1 + i);
      (child.node as Record<string, unknown>).current_parent = id;
      const childId = ids[used]!;
      elements[childId] = child.node;
      used += child.idsUsed;
    }
    node.elements = elements;
    node.states = [];
    return { node, idsUsed: used };
  }
  return { node, idsUsed: 1 };
}

export interface PageSpec {
  /** Nome da página (o editor sanitiza para a chave do índice). */
  name: string;
  /** Título da aba (o `title` nas properties). Padrão: o próprio nome. */
  title?: string;
  width?: number;
  height?: number;
  /** Elementos de raiz já na criação. */
  elements?: ElementSpec[];
}

export interface BuiltNode {
  /** Caminho humano do nó principal (`pages.<id>`). */
  path: string;
  node: Record<string, unknown>;
  /** Escritas de índice que acompanham a criação (`_index.id_to_path` etc.). */
  indexChanges: EditorChange[];
  /** Ids usados, na ordem. */
  ids: string[];
}

/** Monta o nó de página + índices. */
export function buildPageNode(spec: PageSpec, ids: string[]): BuiltNode {
  const pageId = ids[0];
  if (!pageId) throw new Error("sem id disponível para a página");
  const key = sanitizePageName(spec.name);
  const elements: Record<string, unknown> = {};
  let used = 1;
  for (let i = 0; i < (spec.elements?.length ?? 0); i++) {
    const child = buildElementNode(spec.elements![i]!, ids.slice(used), i + 1);
    elements[ids[used]!] = child.node;
    used += child.idsUsed;
  }
  const node = {
    properties: {
      width: spec.width ?? 1080,
      height: spec.height ?? 767,
      min_width_px: 0,
      fixed_width: true,
      new_responsive: true,
      responsive_version: 0,
      element_version: 5,
      title: textValue(spec.title ?? spec.name),
    },
    type: "Page",
    id: pageId,
    name: spec.name,
    elements,
  };
  return {
    path: `pages.${pageId}`,
    node,
    indexChanges: [
      { path: `_index.id_to_path.${pageId}`, value: `pages.${pageId}` },
      { path: `_index.page_name_to_id.${key}`, value: pageId },
      { path: `_index.page_name_to_path.${key}`, value: `pages.${pageId}` },
    ],
    ids: ids.slice(0, used),
  };
}

export interface WorkflowParamSpec {
  /** Nome do parâmetro como aparece no editor. */
  name: string;
  /** Tipo: text, number, date, boolean, custom.<tipo>… */
  type: string;
  optional?: boolean;
  /** Parâmetro vem na URL (para workflows expostos). */
  in_url?: boolean;
  is_list?: boolean;
}

export interface WorkflowActionSpec {
  /** Tipo da action como o editor grava: NewThing, ChangeThing, DeleteThing, ScheduleAPIEvent, TriggerCustomEvent, apiconnector2-<id>.<id>… */
  type: string;
  /** Propriedades cruas da action (constraints, changes, data_source…). */
  properties?: Record<string, unknown>;
}

export interface ApiWorkflowSpec {
  /** Nome técnico do endpoint (`wf_name`) — é o que vai na URL `/wf/<name>`. */
  name: string;
  /** Nome de exibição (o `event_name`/`name` do CustomEvent). Padrão: o nome técnico. */
  displayName?: string;
  /** "Expose as API workflow" — chamável pela Data API. */
  expose?: boolean;
  /** "Run without authentication" (vira `auth_unecessary` no /meta). */
  authUnecessary?: boolean;
  /** Ignora privacy rules na execução. */
  ignorePrivacyRules?: boolean;
  params?: WorkflowParamSpec[];
  /** Actions do corpo do workflow (vão no CustomEvent emparelhado). */
  actions?: WorkflowActionSpec[];
}

/**
 * Monta o par APIEvent + CustomEvent — o formato que o editor grava para um
 * backend workflow: o `APIEvent` é o endpoint (parâmetros, expose, auth) e a
 * action `TriggerCustomEvent` despacha para o `CustomEvent`, que carrega o
 * corpo (as actions de verdade).
 */
export function buildApiWorkflowNodes(spec: ApiWorkflowSpec, ids: string[]): BuiltNode[] {
  const apiId = ids[0];
  const eventId = ids[1];
  const actionId = ids[2];
  if (!apiId || !eventId || !actionId) throw new Error("sem ids disponíveis para o workflow (precisa de 3)");
  const params = spec.params ?? [];
  const displayName = spec.displayName ?? spec.name;

  const parameters: Record<string, unknown> = {};
  const arguments_: Record<string, unknown> = {};
  for (let i = 0; i < params.length; i++) {
    const p = params[i]!;
    parameters[String(i)] = {
      key: p.name,
      value: p.type,
      in_url: p.in_url ? { type: "Yes" } : { type: "Empty" },
      is_list: p.is_list ? { type: "Yes" } : { type: "Empty" },
      optional: p.optional ? { type: "Yes" } : { type: "Empty" },
    };
    arguments_[String(i)] = {
      param_id: p.name,
      arg_value: {
        properties: { name: p.name, btype_id: p.type, event_id: apiId, param_id: p.name },
        type: "APIEventParameter",
        is_slidable: false,
      },
    };
  }

  const apiNode = {
    properties: {
      wf_name: spec.name,
      expose: spec.expose ?? false,
      auth_unecessary: spec.authUnecessary ?? false,
      ignore_privacy_rules: spec.ignorePrivacyRules ?? false,
      ...(params.length ? { parameters } : {}),
    },
    type: "APIEvent",
    id: apiId,
    actions: {
      "0": {
        properties: {
          ...(params.length ? { arguments: arguments_ } : {}),
          custom_event: eventId,
        },
        type: "TriggerCustomEvent",
        id: actionId,
      },
    },
  };

  const ceParameters: Record<string, unknown> = {};
  for (let i = 0; i < params.length; i++) {
    const p = params[i]!;
    ceParameters[String(i)] = {
      is_list: p.is_list ?? false,
      btype_id: p.type,
      optional: p.optional ?? false,
      param_id: p.name,
      param_name: p.name,
    };
  }

  const actions: Record<string, unknown> = {};
  for (let i = 0; i < (spec.actions?.length ?? 0); i++) {
    const a = spec.actions![i]!;
    actions[String(i)] = { properties: a.properties ?? {}, type: a.type, id: ids[3 + i] };
  }
  if (spec.actions && spec.actions.length + 3 > ids.length) {
    throw new Error(`ids insuficientes: ${spec.actions.length} actions pedem ${spec.actions.length + 3} ids`);
  }

  const eventNode = {
    properties: { event_name: displayName, ...(params.length ? { parameters: ceParameters } : {}) },
    type: "CustomEvent",
    id: eventId,
    name: displayName,
    actions,
  };

  return [
    {
      path: `api.${apiId}`,
      node: apiNode,
      indexChanges: [{ path: `_index.id_to_path.${apiId}`, value: `api.${apiId}` }],
      ids: [apiId],
    },
    {
      path: `api.${eventId}`,
      node: eventNode,
      indexChanges: [{ path: `_index.id_to_path.${eventId}`, value: `api.${eventId}` }],
      ids: [eventId],
    },
  ];
}

export interface PageWorkflowSpec {
  /** Id da página (o nó `pages.<id>`). */
  pageId: string;
  /** Tipo do evento: ButtonClicked, PageLoaded, InputChanged… */
  event: string;
  /** Para eventos de elemento: o id do elemento (`properties.element_id`). */
  elementId?: string;
  actions?: WorkflowActionSpec[];
}

/** Monta o nó de workflow de página (`pages.<id>.workflows.<uid>`). */
export function buildPageWorkflowNode(spec: PageWorkflowSpec, ids: string[]): BuiltNode {
  const wfId = ids[0];
  if (!wfId) throw new Error("sem id disponível para o workflow");
  const actions: Record<string, unknown> = {};
  for (let i = 0; i < (spec.actions?.length ?? 0); i++) {
    const a = spec.actions![i]!;
    if (!ids[1 + i]) throw new Error(`ids insuficientes: ${spec.actions!.length} actions pedem ${spec.actions!.length + 1} ids`);
    actions[String(i)] = { properties: a.properties ?? {}, type: a.type, id: ids[1 + i] };
  }
  const node = {
    properties: spec.elementId ? { element_id: spec.elementId } : {},
    type: spec.event,
    id: wfId,
    actions,
  };
  return {
    path: `pages.${spec.pageId}.workflows.${wfId}`,
    node,
    indexChanges: [],
    ids: ids.slice(0, 1 + (spec.actions?.length ?? 0)),
  };
}
