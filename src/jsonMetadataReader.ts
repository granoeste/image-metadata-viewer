import * as fs from 'fs';

/**
 * 生成メタデータを含む JSON ファイルの判別と解析。
 *
 * - ComfyUI API 形式 (`{"<id>": {"class_type", "inputs"}}`)
 * - ComfyUI UI 形式 workflow (`{"nodes": [...], "links": [...]}`) → API 形式に変換して解析
 * - `{"prompt": ..., "workflow": ...}` をまとめた JSON
 * - 画像から書き出したエクスポート形式 (`{"tool", "positive", "negative", "parameter", "raw"}`)
 */

export type JsonMetadata =
  | {
    kind: 'comfyui';
    /** API 形式の prompt（UI 形式から変換した場合は変換結果） */
    rawPrompt: string;
    /** UI 形式の workflow（無ければ空） */
    rawWorkflow: string;
    /** 元の JSON の形式（workflow = UI 形式から変換した） */
    format: 'api' | 'workflow';
  }
  | {
    kind: 'export';
    /** 生成ツール名（"A1111 webUI" / "ComfyUI" 等） */
    tool: string;
    positivePrompt: string;
    negativePrompt: string;
    settings: Record<string, string>;
    raw: string;
  }
  | { kind: 'none' };

export interface ApiNode {
  inputs: Record<string, unknown>;
  class_type: string;
  _meta?: { title: string };
}

export type ApiPrompt = Record<string, ApiNode>;

/** 読み込む JSON の最大サイズ（これより大きいファイルは解析しない） */
const MAX_JSON_SIZE = 32 * 1024 * 1024;

/** UI 上だけに存在し、API 形式には出力されないノード */
const FRONTEND_ONLY_NODES = new Set(['Note', 'MarkdownNote', 'Reroute', 'PrimitiveNode']);
/** API 形式には出力されない widget */
const FRONTEND_ONLY_WIDGETS = new Set(['control_after_generate', 'control_before_generate', 'control_filter_list', 'upload']);
/** seed 系 widget の直後に入る control 値 */
const CONTROL_VALUES = new Set(['fixed', 'increment', 'decrement', 'randomize']);

const MODE_MUTED = 2;
const MODE_BYPASS = 4;

/**
 * widgets_values に名前が無い場合に使う、主要ノードの widget 名（widgets_values の並び順）。
 * control_after_generate は FRONTEND_ONLY_WIDGETS として除外される。
 */
const KNOWN_WIDGETS: Readonly<Record<string, readonly string[]>> = {
  CheckpointLoaderSimple: ['ckpt_name'],
  CLIPTextEncode: ['text'],
  CLIPTextEncodeSDXL: ['width', 'height', 'crop_w', 'crop_h', 'target_width', 'target_height', 'text_g', 'text_l'],
  CLIPSetLastLayer: ['stop_at_clip_layer'],
  CLIPLoader: ['clip_name', 'type', 'device'],
  DualCLIPLoader: ['clip_name1', 'clip_name2', 'type', 'device'],
  UNETLoader: ['unet_name', 'weight_dtype'],
  VAELoader: ['vae_name'],
  LoraLoader: ['lora_name', 'strength_model', 'strength_clip'],
  LoraLoaderModelOnly: ['lora_name', 'strength_model'],
  KSampler: ['seed', 'control_after_generate', 'steps', 'cfg', 'sampler_name', 'scheduler', 'denoise'],
  KSamplerAdvanced: [
    'add_noise', 'noise_seed', 'control_after_generate', 'steps', 'cfg', 'sampler_name', 'scheduler',
    'start_at_step', 'end_at_step', 'return_with_leftover_noise',
  ],
  KSamplerSelect: ['sampler_name'],
  BasicScheduler: ['scheduler', 'steps', 'denoise'],
  RandomNoise: ['noise_seed', 'control_after_generate'],
  CFGGuider: ['cfg'],
  FluxGuidance: ['guidance'],
  ModelSamplingSD3: ['shift'],
  EmptyLatentImage: ['width', 'height', 'batch_size'],
  EmptySD3LatentImage: ['width', 'height', 'batch_size'],
  LoadImage: ['image', 'upload'],
  SaveImage: ['filename_prefix'],
  PrimitiveString: ['value'],
  PrimitiveStringMultiline: ['value'],
  PrimitiveInt: ['value', 'control_after_generate'],
  PrimitiveFloat: ['value'],
  PrimitiveBoolean: ['value'],
};

/** エクスポート形式 parameter のキー → 表示名 */
const EXPORT_SETTING_LABELS: Readonly<Record<string, string>> = {
  model: 'Model',
  sampler: 'Sampler',
  scheduler: 'Scheduler',
  seed: 'Seed',
  cfg: 'CFG',
  steps: 'Steps',
  size: 'Size',
  vae: 'VAE',
  lora: 'LoRA',
  clip: 'CLIP',
  denoise: 'Denoise',
};

type JsonObject = Record<string, unknown>;

function isObject(value: unknown): value is JsonObject {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function isPrimitive(value: unknown): value is string | number | boolean | null {
  return value === null || ['string', 'number', 'boolean'].includes(typeof value);
}

function parseJson(text: string): unknown {
  try {
    return JSON.parse(text);
  } catch {
    return undefined;
  }
}

// ---- 判別 ----

function isApiPrompt(value: unknown): value is ApiPrompt {
  if (!isObject(value)) { return false; }
  const nodes = Object.values(value);
  return nodes.length > 0
    && nodes.every((node) => isObject(node) && typeof node.class_type === 'string' && isObject(node.inputs));
}

/** UI 形式 workflow か（ComfyUI のノードは文字列の type を持つ） */
function isUiWorkflow(value: unknown): boolean {
  return isObject(value) && Array.isArray(value.nodes)
    && (Array.isArray(value.links) || 'last_node_id' in value)
    && value.nodes.some((node) => isObject(node) && typeof node.type === 'string');
}

/** API 形式 / UI 形式 / 文字列化された JSON を、API 形式の文字列と UI 形式の文字列に振り分ける */
function toComfyUI(promptValue: unknown, workflowValue: unknown, workflowText?: string): JsonMetadata {
  const prompt = typeof promptValue === 'string' ? parseJson(promptValue) : promptValue;
  const workflow = typeof workflowValue === 'string' ? parseJson(workflowValue) : workflowValue;
  const rawWorkflow = isUiWorkflow(workflow)
    ? workflowText ?? (typeof workflowValue === 'string' ? workflowValue : JSON.stringify(workflow))
    : '';

  if (isApiPrompt(prompt)) {
    const rawPrompt = typeof promptValue === 'string' ? promptValue : JSON.stringify(prompt);
    return { kind: 'comfyui', rawPrompt, rawWorkflow, format: 'api' };
  }
  const converted = isUiWorkflow(workflow) ? workflowToApiPrompt(workflow) : undefined;
  if (converted && Object.keys(converted).length > 0) {
    return { kind: 'comfyui', rawPrompt: JSON.stringify(converted), rawWorkflow, format: 'workflow' };
  }
  return { kind: 'none' };
}

function toExport(value: JsonObject): JsonMetadata {
  const text = (v: unknown): string => {
    if (typeof v === 'string') { return v; }
    if (v === undefined || v === null) { return ''; }
    return typeof v === 'object' ? JSON.stringify(v) : String(v);
  };
  const parameter = value.parameter;
  // 解析できない文字列（入れ子の dict 等）はそのまま 1 行で表示する
  const params: Record<string, string> = isObject(parameter)
    ? Object.fromEntries(Object.entries(parameter).map(([k, v]) => [k, text(v)]))
    : typeof parameter === 'string' && parameter.trim()
      ? parsePythonDictLiteral(parameter) ?? { Parameters: parameter }
      : {};
  const settings = Object.fromEntries(
    Object.entries(params).map(([k, v]) => [EXPORT_SETTING_LABELS[k] ?? k, v]),
  );
  return {
    kind: 'export',
    tool: text(value.tool),
    positivePrompt: text(value.positive),
    negativePrompt: text(value.negative),
    settings,
    raw: text(value.raw),
  };
}

/** JSON テキストを判別・解析する */
export function parseJsonMetadata(text: string): JsonMetadata {
  const value = parseJson(text.replace(/^﻿/, ''));
  if (!isObject(value)) { return { kind: 'none' }; }

  if (isApiPrompt(value)) {
    return { kind: 'comfyui', rawPrompt: text.replace(/^﻿/, ''), rawWorkflow: '', format: 'api' };
  }
  if (isUiWorkflow(value)) {
    return toComfyUI(undefined, value, text.replace(/^﻿/, ''));
  }
  if ('prompt' in value || 'workflow' in value) {
    const result = toComfyUI(value.prompt, value.workflow);
    if (result.kind !== 'none') { return result; }
  }
  if (typeof value.tool === 'string' && ('positive' in value || 'parameter' in value)) {
    return toExport(value);
  }
  return { kind: 'none' };
}

/** JSON ファイルを読み込んで判別・解析する（読めない・大きすぎる場合は none） */
export async function readJsonMetadata(filePath: string): Promise<JsonMetadata> {
  try {
    const { size } = await fs.promises.stat(filePath);
    if (size > MAX_JSON_SIZE) { return { kind: 'none' }; }
    return parseJsonMetadata(await fs.promises.readFile(filePath, 'utf-8'));
  } catch {
    return { kind: 'none' };
  }
}

// ---- UI 形式 → API 形式 ----

interface UiNode {
  id: string;
  type: string;
  mode: number;
  title?: string;
  inputs: UiInput[];
  widgetsValues: unknown;
  widgetsNamed?: JsonObject;
}

interface UiInput {
  name: string;
  type?: string;
  link: number | null;
  widgetName?: string;
}

interface UiLink {
  originId: string;
  originSlot: number;
  type?: string;
}

type LinkSource =
  | { kind: 'link'; ref: [string, number] }
  | { kind: 'value'; value: unknown };

/**
 * Reroute / バイパスしたノードを通過する際の上流リンク ID。
 * 型が一致する入力のうち、出力と同じスロット番号のものを優先する（ComfyUI のバイパスと同じ）。
 */
function passThroughInput(node: UiNode, link: UiLink): number | undefined {
  const candidates = node.inputs
    .map((input, index) => ({ input, index }))
    .filter(({ input }) => input.link !== null
      && (node.type === 'Reroute' || !link.type || !input.type || input.type === link.type || input.type === '*'));
  const chosen = candidates.find(({ index }) => index === link.originSlot) ?? candidates[0];
  return chosen?.input.link ?? undefined;
}

function toUiNode(raw: unknown): UiNode | undefined {
  if (!isObject(raw) || raw.id === undefined || typeof raw.type !== 'string') { return undefined; }
  const inputs = Array.isArray(raw.inputs) ? raw.inputs.filter(isObject) : [];
  return {
    id: String(raw.id),
    type: raw.type,
    mode: typeof raw.mode === 'number' ? raw.mode : 0,
    title: typeof raw.title === 'string' ? raw.title : undefined,
    inputs: inputs.map((input) => ({
      name: typeof input.name === 'string' ? input.name : '',
      type: typeof input.type === 'string' ? input.type : undefined,
      link: typeof input.link === 'number' ? input.link : null,
      widgetName: isObject(input.widget) && typeof input.widget.name === 'string' ? input.widget.name : undefined,
    })),
    widgetsValues: raw.widgets_values,
    widgetsNamed: isObject(raw.widgets_values_named) ? raw.widgets_values_named : undefined,
  };
}

/** links は配列形式 [id, origin_id, origin_slot, target_id, target_slot, type] とオブジェクト形式の両方がある */
function toLinkMap(rawLinks: unknown): Map<number, UiLink> {
  const entries = (Array.isArray(rawLinks) ? rawLinks : []).flatMap((link): [number, UiLink][] => {
    if (Array.isArray(link) && typeof link[0] === 'number') {
      return [[link[0], { originId: String(link[1]), originSlot: Number(link[2]), type: typeof link[5] === 'string' ? link[5] : undefined }]];
    }
    if (isObject(link) && typeof link.id === 'number') {
      return [[link.id, { originId: String(link.origin_id), originSlot: Number(link.origin_slot), type: typeof link.type === 'string' ? link.type : undefined }]];
    }
    return [];
  });
  return new Map(entries);
}

/** widgets_values を { 名前: 値 } にする（名前が分からない値は捨てる） */
function namedWidgets(node: UiNode): JsonObject {
  if (node.widgetsNamed) { return node.widgetsNamed; }
  if (isObject(node.widgetsValues)) { return node.widgetsValues; }
  if (!Array.isArray(node.widgetsValues)) { return {}; }

  const values = node.widgetsValues;
  const known = KNOWN_WIDGETS[node.type];
  if (known && known.length === values.length) {
    return Object.fromEntries(known.map((name, i) => [name, values[i]]));
  }

  // inputs の widget 名を並び順に対応付ける（seed 系の直後の control 値は飛ばす）
  const names = node.inputs.flatMap((input) => (input.widgetName ? [input.widgetName] : []));
  const controlFree = values.filter((v, i) => !(i > 0 && typeof v === 'string' && CONTROL_VALUES.has(v) && typeof values[i - 1] === 'number'));
  if (names.length > 0 && names.length === controlFree.length) {
    return Object.fromEntries(names.map((name, i) => [name, controlFree[i]]));
  }
  return {};
}

/**
 * ComfyUI の UI 形式 workflow を API 形式 (prompt) に変換する。
 * Reroute はたどり、バイパスしたノードは同じ型の入力元へつなぎ替え、ミュート・メモのノードは除外する。
 * widget 名が分からない値は含めない（完全な変換にはサーバー側のノード定義が必要なため）。
 */
export function workflowToApiPrompt(workflow: unknown): ApiPrompt | undefined {
  if (!isObject(workflow) || !Array.isArray(workflow.nodes)) { return undefined; }
  const nodes = workflow.nodes.map(toUiNode).filter((n): n is UiNode => n !== undefined);
  const nodeById = new Map(nodes.map((n) => [n.id, n]));
  const links = toLinkMap(workflow.links);

  /**
   * リンクの実際の入力元を求める。
   * Reroute / バイパスは通過し、PrimitiveNode はその値、ミュート・メモ等は undefined。
   */
  const resolveLink = (linkId: number, depth = 0): LinkSource | undefined => {
    const link = links.get(linkId);
    const origin = link ? nodeById.get(link.originId) : undefined;
    if (!link || !origin || depth > 64) { return undefined; }
    if (origin.type === 'Reroute' || origin.mode === MODE_BYPASS) {
      const upstream = passThroughInput(origin, link);
      return upstream ? resolveLink(upstream, depth + 1) : undefined;
    }
    if (origin.type === 'PrimitiveNode') {
      const value = Array.isArray(origin.widgetsValues) ? origin.widgetsValues[0] : undefined;
      return isPrimitive(value) ? { kind: 'value', value } : undefined;
    }
    if (origin.mode === MODE_MUTED || FRONTEND_ONLY_NODES.has(origin.type)) { return undefined; }
    return { kind: 'link', ref: [origin.id, link.originSlot] };
  };

  const entries = nodes
    .filter((node) => node.mode !== MODE_MUTED && node.mode !== MODE_BYPASS && !FRONTEND_ONLY_NODES.has(node.type))
    .map((node): [string, ApiNode] => {
      const widgets = Object.entries(namedWidgets(node))
        .filter(([name, value]) => !FRONTEND_ONLY_WIDGETS.has(name) && isPrimitive(value));
      const linked = node.inputs.flatMap((input): [string, unknown][] => {
        const source = input.link !== null ? resolveLink(input.link) : undefined;
        if (!source) { return []; }
        return [[input.widgetName ?? input.name, source.kind === 'link' ? source.ref : source.value]];
      });
      const inputs: Record<string, unknown> = Object.fromEntries([...linked, ...widgets.filter(([name]) => !linked.some(([l]) => l === name))]);
      return [node.id, {
        inputs,
        class_type: node.type,
        ...(node.title && node.title !== node.type ? { _meta: { title: node.title } } : {}),
      }];
    });

  return Object.fromEntries(entries);
}

// ---- Python dict 文字列 ----

type DictToken =
  | { kind: 'value'; text: string }
  | { kind: 'colon' }
  | { kind: 'comma' };

/** クォート文字列を読む。閉じクォートが無ければ undefined */
function readQuoted(src: string, start: number, end: number): { text: string; next: number } | undefined {
  const quote = src[start];
  let text = '';
  let i = start + 1;
  while (i < end && src[i] !== quote) {
    if (src[i] === '\\' && i + 1 < end) {
      const escaped = src[i + 1];
      text += escaped === 'n' ? '\n' : escaped === 't' ? '\t' : escaped;
      i += 2;
    } else {
      text += src[i];
      i += 1;
    }
  }
  return i < end ? { text, next: i + 1 } : undefined;
}

function tokenizeDict(src: string, start: number, end: number): DictToken[] | undefined {
  const tokens: DictToken[] = [];
  let i = start;
  while (i < end) {
    const ch = src[i];
    if (/\s/.test(ch)) {
      i += 1;
    } else if (ch === ':' || ch === ',') {
      tokens.push({ kind: ch === ':' ? 'colon' : 'comma' });
      i += 1;
    } else if (ch === "'" || ch === '"') {
      const quoted = readQuoted(src, i, end);
      if (!quoted) { return undefined; }
      tokens.push({ kind: 'value', text: quoted.text });
      i = quoted.next;
    } else {
      // 数値・None・True/False 等のクォート無しの値
      const bare = /^[^,:\s'"]+/.exec(src.slice(i, end));
      if (!bare) { return undefined; }
      tokens.push({ kind: 'value', text: bare[0] });
      i += bare[0].length;
    }
  }
  return tokens;
}

/**
 * Python の dict リテラル文字列 (`{'model': 'x', 'seed': 1}`) を { キー: 値の文字列 } にする。
 * 値は文字列・数値・None/True/False を想定（入れ子は非対応）。解析できなければ undefined。
 */
export function parsePythonDictLiteral(text: string): Record<string, string> | undefined {
  const src = text.trim();
  if (!src.startsWith('{') || !src.endsWith('}')) { return undefined; }
  const tokens = tokenizeDict(src, 1, src.length - 1);
  if (!tokens) { return undefined; }

  // key : value ( , key : value )* ,?
  const entries: [string, string][] = [];
  for (let k = 0; k < tokens.length; k += 4) {
    const [key, colon, value, comma] = tokens.slice(k, k + 4);
    if (key?.kind !== 'value' || colon?.kind !== 'colon' || value?.kind !== 'value') { return undefined; }
    if (comma !== undefined && comma.kind !== 'comma') { return undefined; }
    entries.push([key.text, value.text]);
  }
  return Object.fromEntries(entries);
}
