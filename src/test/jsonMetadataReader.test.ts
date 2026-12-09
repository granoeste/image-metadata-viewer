import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import {
  parseJsonMetadata,
  readJsonMetadata,
  workflowToApiPrompt,
  parsePythonDictLiteral,
} from '../jsonMetadataReader';

// ---- 判別 ----

const API_PROMPT = {
  '3': { inputs: { seed: 1, steps: 20, model: ['4', 0] }, class_type: 'KSampler' },
  '4': { inputs: { ckpt_name: 'a.safetensors' }, class_type: 'CheckpointLoaderSimple' },
};

test('parseJsonMetadata: API 形式を comfyui (api) と判別する', () => {
  const text = JSON.stringify(API_PROMPT);
  const result = parseJsonMetadata(text);
  assert.equal(result.kind, 'comfyui');
  assert.equal(result.kind === 'comfyui' && result.format, 'api');
  assert.equal(result.kind === 'comfyui' && result.rawPrompt, text);
  assert.equal(result.kind === 'comfyui' && result.rawWorkflow, '');
});

test('parseJsonMetadata: UI 形式を comfyui (workflow) と判別し API 形式に変換する', () => {
  const workflow = {
    last_node_id: 2,
    nodes: [
      { id: 1, type: 'CLIPTextEncode', mode: 0, inputs: [], widgets_values: ['a cat'] },
      { id: 2, type: 'Note', mode: 0, inputs: [], widgets_values: ['memo'] },
    ],
    links: [],
  };
  const text = JSON.stringify(workflow);
  const result = parseJsonMetadata(text);
  assert.equal(result.kind, 'comfyui');
  if (result.kind !== 'comfyui') { return; }
  assert.equal(result.format, 'workflow');
  assert.equal(result.rawWorkflow, text);
  assert.deepEqual(JSON.parse(result.rawPrompt), {
    '1': { inputs: { text: 'a cat' }, class_type: 'CLIPTextEncode' },
  });
});

test('parseJsonMetadata: {prompt, workflow} をまとめた JSON も読む', () => {
  const workflow = { nodes: [{ id: 3, type: 'KSampler', mode: 0 }], links: [] };
  const text = JSON.stringify({ prompt: JSON.stringify(API_PROMPT), workflow });
  const result = parseJsonMetadata(text);
  assert.equal(result.kind, 'comfyui');
  if (result.kind !== 'comfyui') { return; }
  assert.equal(result.format, 'api');
  assert.deepEqual(JSON.parse(result.rawPrompt), API_PROMPT);
  assert.deepEqual(JSON.parse(result.rawWorkflow), workflow);
});

test('parseJsonMetadata: エクスポート形式 {tool, positive, ...} を読む', () => {
  const text = JSON.stringify({
    tool: 'A1111 webUI',
    positive: 'masterpiece, 1girl',
    negative: 'lowres',
    parameter: "{'model': 'novaAnimeXL_ilV160', 'sampler': 'DPM++ 2M', 'seed': '1851303817', 'cfg': '7', 'steps': '30', 'size': '1440x1080'}",
    raw: 'masterpiece, 1girl',
  });
  const result = parseJsonMetadata(text);
  assert.deepEqual(result, {
    kind: 'export',
    tool: 'A1111 webUI',
    positivePrompt: 'masterpiece, 1girl',
    negativePrompt: 'lowres',
    settings: {
      Model: 'novaAnimeXL_ilV160',
      Sampler: 'DPM++ 2M',
      Seed: '1851303817',
      CFG: '7',
      Steps: '30',
      Size: '1440x1080',
    },
    raw: 'masterpiece, 1girl',
  });
});

test('parseJsonMetadata: エクスポート形式の parameter がオブジェクトでも読む', () => {
  const result = parseJsonMetadata(JSON.stringify({ tool: 'ComfyUI', positive: 'p', parameter: { seed: 1, custom_key: 'x' } }));
  assert.equal(result.kind, 'export');
  assert.deepEqual(result.kind === 'export' && result.settings, { Seed: '1', custom_key: 'x' });
});

test('parseJsonMetadata: 無関係な JSON・壊れた JSON は none', () => {
  for (const text of ['{"name":"pkg","version":"1.0.0"}', '[1,2,3]', '{ broken', '', 'null', '{"1": {"foo": 1}}']) {
    assert.equal(parseJsonMetadata(text).kind, 'none', text);
  }
});

// ---- UI → API 変換 ----

test('workflowToApiPrompt: widgets_values_named を優先し、リンク済みの widget はリンクで上書きする', () => {
  const api = workflowToApiPrompt({
    nodes: [
      { id: 1, type: 'PrimitiveStringMultiline', mode: 0, inputs: [], widgets_values: ['hello'], widgets_values_named: { value: 'hello' } },
      {
        id: 2, type: 'MyEncoder', mode: 0, title: 'Encode',
        inputs: [{ name: 'prompt', link: 10, widget: { name: 'prompt' } }],
        widgets_values: ['', 512], widgets_values_named: { prompt: '', width: 512 },
      },
      { id: 3, type: 'RandomNoise', mode: 0, inputs: [], widgets_values: [42, 'randomize'], widgets_values_named: { noise_seed: 42, control_after_generate: 'randomize' } },
    ],
    links: [[10, 1, 0, 2, 0, 'STRING']],
  });
  assert.deepEqual(api, {
    '1': { inputs: { value: 'hello' }, class_type: 'PrimitiveStringMultiline' },
    '2': { inputs: { prompt: ['1', 0], width: 512 }, class_type: 'MyEncoder', _meta: { title: 'Encode' } },
    '3': { inputs: { noise_seed: 42 }, class_type: 'RandomNoise' },
  });
});

test('workflowToApiPrompt: dict 形式の widgets_values (VHS 等) をそのまま引数にする', () => {
  const api = workflowToApiPrompt({
    nodes: [{ id: 5, type: 'VHS_VideoCombine', mode: 0, inputs: [], widgets_values: { frame_rate: 24, videopreview: { hidden: false } } }],
    links: [],
  });
  assert.deepEqual(api?.['5'].inputs, { frame_rate: 24 });
});

test('workflowToApiPrompt: 名前の無い widgets_values は既知ノードの引数名で補い、seed の後の control 値を飛ばす', () => {
  const api = workflowToApiPrompt({
    nodes: [
      { id: 3, type: 'KSampler', mode: 0, inputs: [{ name: 'model', link: 1 }], widgets_values: [123, 'fixed', 20, 7, 'euler', 'normal', 1] },
      { id: 4, type: 'CheckpointLoaderSimple', mode: 0, inputs: [], widgets_values: ['a.safetensors'] },
    ],
    links: [[1, 4, 0, 3, 0, 'MODEL']],
  });
  assert.deepEqual(api?.['3'].inputs, {
    model: ['4', 0], seed: 123, steps: 20, cfg: 7, sampler_name: 'euler', scheduler: 'normal', denoise: 1,
  });
});

test('workflowToApiPrompt: inputs の widget 名から配列の widgets_values を対応付ける', () => {
  const api = workflowToApiPrompt({
    nodes: [{
      id: 7, type: 'UnknownNode', mode: 0,
      inputs: [{ name: 'image', link: null }, { name: 'strength', link: null, widget: { name: 'strength' } }, { name: 'label', link: null, widget: { name: 'label' } }],
      widgets_values: [0.5, 'x'],
    }],
    links: [],
  });
  assert.deepEqual(api?.['7'].inputs, { strength: 0.5, label: 'x' });
});

test('workflowToApiPrompt: Reroute をたどり、ミュート・メモのノードを除外する', () => {
  const api = workflowToApiPrompt({
    nodes: [
      { id: 1, type: 'CheckpointLoaderSimple', mode: 0, inputs: [], widgets_values: ['a.safetensors'] },
      { id: 2, type: 'Reroute', mode: 0, inputs: [{ name: '', link: 1 }] },
      { id: 3, type: 'KSamplerSelect', mode: 0, inputs: [{ name: 'model', link: 2 }], widgets_values: ['euler'] },
      { id: 4, type: 'SaveImage', mode: 2, inputs: [], widgets_values: ['out'] },
      { id: 5, type: 'MarkdownNote', mode: 0, inputs: [], widgets_values: ['# memo'] },
    ],
    links: [
      [1, 1, 0, 2, 0, '*'],
      [2, 2, 0, 3, 0, 'MODEL'],
    ],
  });
  assert.deepEqual(Object.keys(api ?? {}).sort(), ['1', '3']);
  assert.deepEqual(api?.['3'].inputs.model, ['1', 0]);
});

test('workflowToApiPrompt: バイパスしたノードは同じ型の入力元へつなぎ替える', () => {
  const api = workflowToApiPrompt({
    nodes: [
      { id: 1, type: 'CheckpointLoaderSimple', mode: 0, inputs: [], widgets_values: ['a.safetensors'] },
      { id: 2, type: 'LoraLoaderModelOnly', mode: 4, inputs: [{ name: 'model', type: 'MODEL', link: 1 }], widgets_values: ['l.safetensors', 1] },
      { id: 3, type: 'KSamplerSelect', mode: 0, inputs: [{ name: 'model', link: 2 }], widgets_values: ['euler'] },
    ],
    links: [
      { id: 1, origin_id: 1, origin_slot: 0, target_id: 2, target_slot: 0, type: 'MODEL' },
      { id: 2, origin_id: 2, origin_slot: 0, target_id: 3, target_slot: 0, type: 'MODEL' },
    ],
  });
  assert.equal(api?.['2'], undefined);
  assert.deepEqual(api?.['3'].inputs.model, ['1', 0]);
});

test('parseJsonMetadata: ノードの無い・全ノードがミュートの workflow や汎用グラフ JSON は none', () => {
  const cases = [
    { nodes: [], links: [] },
    { nodes: [{ id: 1, type: 'KSampler', mode: 2, inputs: [], widgets_values: [] }], links: [] },
    { nodes: [{ id: 'a', label: 'graph node' }], links: [{ from: 'a', to: 'b' }] },
  ];
  for (const value of cases) {
    assert.equal(parseJsonMetadata(JSON.stringify(value)).kind, 'none', JSON.stringify(value));
  }
});

test('workflowToApiPrompt: PrimitiveNode からのリンクは PrimitiveNode の値を入れる', () => {
  const api = workflowToApiPrompt({
    nodes: [
      { id: 1, type: 'PrimitiveNode', mode: 0, outputs: [], widgets_values: [777, 'fixed'] },
      // widget 名は inputs からしか分からず、widgets_values は持たないケース
      { id: 2, type: 'UnknownSampler', mode: 0, inputs: [{ name: 'seed', link: 5, widget: { name: 'seed' } }] },
    ],
    links: [[5, 1, 0, 2, 0, 'INT']],
  });
  assert.deepEqual(api?.['2'].inputs, { seed: 777 });
  assert.equal(api?.['1'], undefined);
});

test('workflowToApiPrompt: バイパスは出力と同じスロット番号の入力を優先する', () => {
  const api = workflowToApiPrompt({
    nodes: [
      { id: 1, type: 'LoadImage', mode: 0, inputs: [], widgets_values: ['a.png', 'image'] },
      { id: 2, type: 'LoadImage', mode: 0, inputs: [], widgets_values: ['b.png', 'image'] },
      {
        id: 3, type: 'ImageBlend', mode: 4,
        inputs: [{ name: 'image1', type: 'IMAGE', link: 1 }, { name: 'image2', type: 'IMAGE', link: 2 }],
      },
      { id: 4, type: 'SaveImage', mode: 0, inputs: [{ name: 'images', link: 3 }], widgets_values: ['out'] },
    ],
    links: [
      [1, 1, 0, 3, 0, 'IMAGE'],
      [2, 2, 0, 3, 1, 'IMAGE'],
      [3, 3, 1, 4, 0, 'IMAGE'], // バイパスしたノードの 2 番目 (slot 1) の出力
    ],
  });
  assert.deepEqual(api?.['4'].inputs.images, ['2', 0]);
});

test('parseJsonMetadata: エクスポート形式の parameter が解析できなければ元の文字列を表示する / 入れ子は JSON 文字列', () => {
  const nested = parseJsonMetadata(JSON.stringify({ tool: 'X', positive: 'p', parameter: "{'a': {'b': 1}}" }));
  assert.deepEqual(nested.kind === 'export' && nested.settings, { Parameters: "{'a': {'b': 1}}" });
  const obj = parseJsonMetadata(JSON.stringify({ tool: 'X', positive: 'p', parameter: { lora: { name: 'l', w: 1 } } }));
  assert.deepEqual(obj.kind === 'export' && obj.settings, { LoRA: '{"name":"l","w":1}' });
});

test('workflowToApiPrompt: nodes が無ければ undefined', () => {
  assert.equal(workflowToApiPrompt({}), undefined);
  assert.equal(workflowToApiPrompt(null), undefined);
});

// ---- Python dict 文字列 ----

test('parsePythonDictLiteral: シングル / ダブルクォートとエスケープを読む', () => {
  assert.deepEqual(
    parsePythonDictLiteral(`{'a': 'x', "b": "it's", 'c': 'say \\'hi\\'', 'd': 3, 'e': None, 'f': True}`),
    { a: 'x', b: "it's", c: "say 'hi'", d: '3', e: 'None', f: 'True' },
  );
  assert.deepEqual(parsePythonDictLiteral('{}'), {});
  assert.equal(parsePythonDictLiteral('not a dict'), undefined);
  assert.equal(parsePythonDictLiteral("{'a': 'unterminated}"), undefined);
});

// ---- ファイル読み込み ----

test('readJsonMetadata: ファイルを読んで判別する / 存在しないファイルは none', async () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'jsonmeta-'));
  const file = path.join(dir, 'a.api.json');
  fs.writeFileSync(file, '﻿' + JSON.stringify(API_PROMPT)); // BOM 付きでも読む
  assert.equal((await readJsonMetadata(file)).kind, 'comfyui');
  assert.equal((await readJsonMetadata(path.join(dir, 'missing.json'))).kind, 'none');
});

// ---- 実ファイル（あれば） ----

const SAMPLE_DIR = process.env.JSON_SAMPLE_DIR;
test('実ファイル: workflow.json の変換結果が同じ実行の api.json と一致する', { skip: !SAMPLE_DIR }, async () => {
  const wf = await readJsonMetadata(path.join(SAMPLE_DIR!, '0100.workflow.json'));
  const api = JSON.parse(fs.readFileSync(path.join(SAMPLE_DIR!, '0100.api.json'), 'utf-8'));
  assert.equal(wf.kind, 'comfyui');
  if (wf.kind !== 'comfyui') { return; }
  const converted = JSON.parse(wf.rawPrompt);
  assert.deepEqual(Object.keys(converted).sort(), Object.keys(api).sort());
  for (const id of Object.keys(api)) {
    assert.equal(converted[id].class_type, api[id].class_type, `class_type of ${id}`);
    assert.deepEqual(converted[id].inputs, api[id].inputs, `inputs of ${id}`);
  }
});
