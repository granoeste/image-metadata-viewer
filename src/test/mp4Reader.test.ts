import { test } from 'node:test';
import * as assert from 'node:assert/strict';
import * as fs from 'fs';
import * as os from 'os';
import * as path from 'path';
import { parseMoovBuffer, readMp4Metadata, extractComfyUIFromMp4Tags } from '../mp4Reader';

// ---- テスト用 MP4 アトム組み立てヘルパー ----

function atom(type: string, ...payload: Buffer[]): Buffer {
  const body = Buffer.concat(payload);
  const header = Buffer.alloc(8);
  header.writeUInt32BE(8 + body.length, 0);
  header.write(type, 4, 'latin1');
  return Buffer.concat([header, body]);
}

function u32(...values: number[]): Buffer {
  const buf = Buffer.alloc(values.length * 4);
  values.forEach((v, i) => buf.writeUInt32BE(v, i * 4));
  return buf;
}

/** iTunes 形式のテキストアイテム (©cmt 等) */
function textItem(type: string, text: string): Buffer {
  return atom(type, atom('data', u32(1, 0), Buffer.from(text, 'utf-8')));
}

function hdlr(handler: string): Buffer {
  return atom('hdlr', u32(0, 0), Buffer.from(handler, 'latin1'), Buffer.alloc(12), Buffer.from([0]));
}

function videoTrak(opts: { width: number; height: number; timescale: number; duration: number; frames: number }): Buffer {
  // VisualSampleEntry: 6 reserved + 2 dref index + 16 predefined/reserved + width/height (+ 残りは省略)
  const entryBody = Buffer.alloc(70);
  entryBody.writeUInt16BE(1, 6);
  entryBody.writeUInt16BE(opts.width, 24);
  entryBody.writeUInt16BE(opts.height, 26);
  const stsd = atom('stsd', u32(0, 1), atom('avc1', entryBody));
  const stsz = atom('stsz', u32(0, 0, opts.frames));
  const mdhd = atom('mdhd', u32(0, 0, 0, opts.timescale, opts.duration), Buffer.alloc(4));
  return atom('trak',
    atom('mdia', mdhd, hdlr('vide'), atom('minf', atom('stbl', stsd, stsz))),
  );
}

function audioTrak(): Buffer {
  const mdhd = atom('mdhd', u32(0, 0, 0, 44100, 441000), Buffer.alloc(4));
  return atom('trak', atom('mdia', mdhd, hdlr('soun')));
}

function udtaWithTags(items: Buffer[]): Buffer {
  return atom('udta', atom('meta', u32(0), hdlr('mdir'), atom('ilst', ...items)));
}

function mvhd(timescale: number, duration: number): Buffer {
  return atom('mvhd', u32(0, 0, 0, timescale, duration), Buffer.alloc(80));
}

const SAMPLE_PROMPT = { '1': { inputs: { text: 'a cat' }, class_type: 'CLIPTextEncode' } };
const SAMPLE_WORKFLOW = { last_node_id: 1, nodes: [] };
const SAMPLE_COMMENT = JSON.stringify({ prompt: JSON.stringify(SAMPLE_PROMPT), workflow: SAMPLE_WORKFLOW });

function sampleMoov(): Buffer {
  return atom('moov',
    mvhd(1000, 10125),
    audioTrak(),
    videoTrak({ width: 672, height: 896, timescale: 12288, duration: 124416, frames: 243 }),
    udtaWithTags([textItem('©too', 'Lavf61.7.100'), textItem('©cmt', SAMPLE_COMMENT)]),
  );
}

// ---- parseMoovBuffer ----

test('parseMoovBuffer: iTunes 形式のタグを正規化したキーで読み取る', () => {
  const { tags } = parseMoovBuffer(sampleMoov());
  assert.equal(tags.get('comment'), SAMPLE_COMMENT);
  assert.equal(tags.get('encoder'), 'Lavf61.7.100');
});

test('parseMoovBuffer: 映像トラックから解像度・長さ・フレーム数・コーデックを得る', () => {
  const { video } = parseMoovBuffer(sampleMoov());
  assert.deepEqual(video, {
    width: 672,
    height: 896,
    durationSec: 10.125,
    frameCount: 243,
    fps: 24,
    codec: 'avc1',
  });
});

test('parseMoovBuffer: QuickTime 形式の udta テキストアトムを読む', () => {
  const text = Buffer.from('hello', 'utf-8');
  const len = Buffer.alloc(4);
  len.writeUInt16BE(text.length, 0);
  const moov = atom('moov', atom('udta', atom('©cmt', len, text)));
  assert.equal(parseMoovBuffer(moov).tags.get('comment'), 'hello');
});

test('parseMoovBuffer: keys + ilst (mdta) 形式の任意キーを読む', () => {
  const keyName = Buffer.from('prompt', 'latin1');
  const keyEntry = Buffer.concat([u32(8 + keyName.length), Buffer.from('mdta', 'latin1'), keyName]);
  const keys = atom('keys', u32(0, 1), keyEntry);
  // ilst のアイテム型は keys の 1 始まりインデックス (uint32)
  const data = atom('data', u32(1, 0), Buffer.from('{}', 'utf-8'));
  const ilstItem = Buffer.concat([u32(8 + data.length, 1), data]);
  const moov = atom('moov', atom('meta', u32(0), hdlr('mdta'), keys, atom('ilst', ilstItem)));
  assert.equal(parseMoovBuffer(moov).tags.get('prompt'), '{}');
});

test('parseMoovBuffer: 壊れたアトムサイズでも例外・無限ループにならない', () => {
  const broken = Buffer.concat([atom('moov', udtaWithTags([textItem('©cmt', 'x')])), Buffer.alloc(4)]);
  broken.writeUInt32BE(0xffffff, 8); // udta のサイズを範囲外にする
  const result = parseMoovBuffer(broken);
  assert.equal(result.tags.size, 0);

  const zeroSized = Buffer.from([0, 0, 0, 16, 0x6d, 0x6f, 0x6f, 0x76, 0, 0, 0, 0, 0, 0, 0, 0]);
  assert.doesNotThrow(() => parseMoovBuffer(zeroSized));
});

// ---- readMp4Metadata ----

function writeTempFile(name: string, data: Buffer): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mp4reader-'));
  const file = path.join(dir, name);
  fs.writeFileSync(file, data);
  return file;
}

test('readMp4Metadata: mdat の後ろにある moov を読み取る', async () => {
  const file = writeTempFile('tail.mp4', Buffer.concat([
    atom('ftyp', Buffer.from('isom', 'latin1'), u32(512)),
    atom('mdat', Buffer.alloc(200_000)),
    sampleMoov(),
  ]));
  const meta = await readMp4Metadata(file);
  assert.equal(meta.tags.get('comment'), SAMPLE_COMMENT);
  assert.equal(meta.video?.width, 672);
});

test('readMp4Metadata: MP4 でないファイルはエラーにする', async () => {
  const file = writeTempFile('fake.mp4', Buffer.from('this is not an mp4 file at all'));
  await assert.rejects(readMp4Metadata(file), /Not a valid MP4 file/);
});

test('readMp4Metadata: moov が無いファイルはエラーにする', async () => {
  const file = writeTempFile('nomoov.mp4', atom('ftyp', Buffer.from('isom', 'latin1'), u32(512)));
  await assert.rejects(readMp4Metadata(file), /moov/);
});

test('readMp4Metadata: 書き込み途中 (mdat がファイル終端を超える) のファイルは moov 未検出エラー', async () => {
  const mdat = atom('mdat', Buffer.alloc(1000)).subarray(0, 500); // サイズ 1008 だが実体は 500 バイト
  const file = writeTempFile('partial.mp4', Buffer.concat([atom('ftyp', Buffer.from('isom', 'latin1'), u32(512)), mdat]));
  await assert.rejects(readMp4Metadata(file), /moov atom not found/);
});

test('parseMoovBuffer: mdta キーの com.apple.quicktime.comment を comment に正規化する', () => {
  const keyName = Buffer.from('com.apple.quicktime.comment', 'latin1');
  const keys = atom('keys', u32(0, 1), u32(8 + keyName.length), Buffer.from('mdta', 'latin1'), keyName);
  const data = atom('data', u32(1, 0), Buffer.from('hi', 'utf-8'));
  const moov = atom('moov', atom('meta', u32(0), hdlr('mdta'), keys, atom('ilst', u32(8 + data.length, 1), data)));
  assert.equal(parseMoovBuffer(moov).tags.get('comment'), 'hi');
});

// ---- extractComfyUIFromMp4Tags ----

test('extractComfyUIFromMp4Tags: comment JSON の prompt(文字列) / workflow(オブジェクト) を取り出す', () => {
  const { rawPrompt, rawWorkflow } = extractComfyUIFromMp4Tags(new Map([['comment', SAMPLE_COMMENT]]));
  assert.deepEqual(JSON.parse(rawPrompt), SAMPLE_PROMPT);
  assert.deepEqual(JSON.parse(rawWorkflow), SAMPLE_WORKFLOW);
});

test('extractComfyUIFromMp4Tags: prompt / workflow キーが直接あればそれを優先する', () => {
  const tags = new Map([['prompt', '{"a":1}'], ['workflow', '{"b":2}'], ['comment', SAMPLE_COMMENT]]);
  assert.deepEqual(extractComfyUIFromMp4Tags(tags), { rawPrompt: '{"a":1}', rawWorkflow: '{"b":2}' });
});

test('extractComfyUIFromMp4Tags: ComfyUI 以外の comment は無視する', () => {
  for (const comment of ['just a comment', '[1,2]', '{"other":1}', 'null']) {
    assert.deepEqual(extractComfyUIFromMp4Tags(new Map([['comment', comment]])), { rawPrompt: '', rawWorkflow: '' });
  }
});

// ---- 実ファイル（あれば） ----

const REAL_SAMPLE = process.env.MP4_SAMPLE;
test('実ファイル: MP4_SAMPLE の ComfyUI メタデータを読める', { skip: !REAL_SAMPLE }, async () => {
  const meta = await readMp4Metadata(REAL_SAMPLE!);
  const { rawPrompt, rawWorkflow } = extractComfyUIFromMp4Tags(meta.tags);
  assert.ok(rawPrompt.length > 0);
  assert.ok(rawWorkflow.length > 0);
  assert.ok(meta.video?.width);
});
