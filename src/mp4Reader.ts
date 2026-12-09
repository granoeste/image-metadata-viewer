import * as fs from 'fs';

/**
 * MP4 / ISO BMFF のメタデータ読み取り。
 *
 * ComfyUI (VideoHelperSuite の Video Combine 等) は ffmpeg 経由で
 * `comment` タグ (moov/udta/meta/ilst/©cmt) に `{"prompt": ..., "workflow": ...}` の
 * JSON を書き込む。ffmpeg 既定の出力では moov がファイル末尾 (mdat の後ろ) に置かれるため、
 * トップレベルのアトムヘッダだけを seek でたどり、moov 部分のみを読み込む。
 */

/** 映像トラックの基本情報 */
export interface Mp4VideoInfo {
  width?: number;
  height?: number;
  durationSec?: number;
  frameCount?: number;
  fps?: number;
  codec?: string;
}

export interface Mp4Metadata {
  /** メタデータタグ（キーは comment / encoder / title など正規化済み） */
  tags: Map<string, string>;
  video?: Mp4VideoInfo;
}

export interface ComfyUIRawData {
  rawPrompt: string;
  rawWorkflow: string;
}

/** moov の最大サイズ（これを超えるファイルは異常とみなす） */
const MAX_MOOV_SIZE = 64 * 1024 * 1024;
/** data アトムの型: UTF-8 テキスト */
const DATA_TYPE_UTF8 = 1;

/** iTunes / QuickTime のタグ名 → 正規化キー（ffprobe の表記に合わせる） */
const TAG_KEY_NAMES: Readonly<Record<string, string>> = {
  '©cmt': 'comment',
  '©too': 'encoder',
  '©nam': 'title',
  '©ART': 'artist',
  '©alb': 'album',
  '©day': 'date',
  '©gen': 'genre',
  '©des': 'description',
  'desc': 'description',
  'ldes': 'synopsis',
  'cprt': 'copyright',
  // QuickTime mdta (keys) 形式
  'com.apple.quicktime.comment': 'comment',
  'com.apple.quicktime.title': 'title',
  'com.apple.quicktime.description': 'description',
};

interface Atom {
  type: string;
  /** ヘッダを除いたペイロード開始位置 */
  dataStart: number;
  end: number;
}

interface Range {
  dataStart: number;
  end: number;
}

function readAtomHeader(buf: Buffer, offset: number, limit: number): Atom | undefined {
  if (offset + 8 > limit) { return undefined; }
  const size32 = buf.readUInt32BE(offset);
  const type = buf.toString('latin1', offset + 4, offset + 8);
  let size = size32;
  let headerSize = 8;
  if (size32 === 1) {
    if (offset + 16 > limit) { return undefined; }
    size = Number(buf.readBigUInt64BE(offset + 8));
    headerSize = 16;
  } else if (size32 === 0) {
    size = limit - offset; // 0 = 親の終端まで
  }
  if (size < headerSize || offset + size > limit) { return undefined; }
  return { type, dataStart: offset + headerSize, end: offset + size };
}

/** 範囲内の子アトムを列挙する（壊れたアトムに当たった時点で打ち切る） */
function childAtoms(buf: Buffer, range: Range): Atom[] {
  const atoms: Atom[] = [];
  let offset = range.dataStart;
  for (;;) {
    const atom = readAtomHeader(buf, offset, range.end);
    if (!atom) { return atoms; }
    atoms.push(atom);
    offset = atom.end; // size >= 8 なので必ず前進する
  }
}

function findChild(buf: Buffer, range: Range | undefined, type: string): Atom | undefined {
  return range ? childAtoms(buf, range).find((a) => a.type === type) : undefined;
}

function findPath(buf: Buffer, range: Range | undefined, types: string[]): Atom | undefined {
  return types.reduce<Range | undefined>((cur, type) => findChild(buf, cur, type), range) as Atom | undefined;
}

function readU32(buf: Buffer, offset: number, end: number): number | undefined {
  return offset + 4 <= end ? buf.readUInt32BE(offset) : undefined;
}

function readU16(buf: Buffer, offset: number, end: number): number | undefined {
  return offset + 2 <= end ? buf.readUInt16BE(offset) : undefined;
}

function readU64(buf: Buffer, offset: number, end: number): number | undefined {
  return offset + 8 <= end ? Number(buf.readBigUInt64BE(offset)) : undefined;
}

/** mvhd / mdhd から { timescale, duration } を読む（version 0/1 両対応） */
function readTimescaleDuration(buf: Buffer, atom: Atom | undefined): { timescale: number; duration: number } | undefined {
  if (!atom || atom.dataStart >= atom.end) { return undefined; }
  const version = buf[atom.dataStart];
  // fullbox(4) + creation/modification time (4+4 or 8+8)
  const tsOffset = atom.dataStart + (version === 1 ? 20 : 12);
  const timescale = readU32(buf, tsOffset, atom.end);
  const duration = version === 1
    ? readU64(buf, tsOffset + 4, atom.end)
    : readU32(buf, tsOffset + 4, atom.end);
  if (!timescale || duration === undefined) { return undefined; }
  return { timescale, duration };
}

function round(value: number, digits: number): number {
  const factor = 10 ** digits;
  return Math.round(value * factor) / factor;
}

// ---- タグ ----

/** ilst アイテム内の data アトムから UTF-8 テキストを取り出す */
function readDataText(buf: Buffer, item: Atom): string | undefined {
  const data = findChild(buf, item, 'data');
  if (!data) { return undefined; }
  if (readU32(buf, data.dataStart, data.end) !== DATA_TYPE_UTF8) { return undefined; }
  // type(4) + locale(4)
  const textStart = data.dataStart + 8;
  return textStart <= data.end ? buf.toString('utf-8', textStart, data.end) : undefined;
}

/** freeform アイテム (----) の name を読む */
function readFreeformName(buf: Buffer, item: Atom): string | undefined {
  const name = findChild(buf, item, 'name');
  // fullbox(4) + name
  return name && name.dataStart + 4 <= name.end
    ? buf.toString('utf-8', name.dataStart + 4, name.end)
    : undefined;
}

/** QuickTime の keys アトム（mdta 形式のキー一覧） */
function readKeys(buf: Buffer, keys: Atom | undefined): string[] {
  if (!keys) { return []; }
  const count = readU32(buf, keys.dataStart + 4, keys.end) ?? 0;
  const names: string[] = [];
  let offset = keys.dataStart + 8;
  for (let i = 0; i < count; i++) {
    const size = readU32(buf, offset, keys.end);
    if (size === undefined || size < 8 || offset + size > keys.end) { break; }
    names.push(buf.toString('utf-8', offset + 8, offset + size));
    offset += size;
  }
  return names;
}

/** meta アトムの子要素の開始位置（ISO は fullbox、QuickTime は fullbox なし） */
function metaChildrenRange(buf: Buffer, meta: Atom): Range {
  const isQuickTimeStyle = meta.dataStart + 8 <= meta.end
    && buf.toString('latin1', meta.dataStart + 4, meta.dataStart + 8) === 'hdlr';
  return { dataStart: meta.dataStart + (isQuickTimeStyle ? 0 : 4), end: meta.end };
}

function readMetaTags(buf: Buffer, meta: Atom): [string, string][] {
  const range = metaChildrenRange(buf, meta);
  const keyNames = readKeys(buf, findChild(buf, range, 'keys'));
  const ilst = findChild(buf, range, 'ilst');
  if (!ilst) { return []; }

  const entries: [string, string][] = [];
  for (const item of childAtoms(buf, ilst)) {
    const keyIndex = Buffer.from(item.type, 'latin1').readUInt32BE(0);
    const key = keyNames.length > 0 && keyIndex >= 1 && keyIndex <= keyNames.length
      ? TAG_KEY_NAMES[keyNames[keyIndex - 1]] ?? keyNames[keyIndex - 1]
      : item.type === '----'
        ? readFreeformName(buf, item)
        : TAG_KEY_NAMES[item.type] ?? item.type;
    const value = readDataText(buf, item);
    if (key && value !== undefined) {
      entries.push([key, value]);
    }
  }
  return entries;
}

/** QuickTime 形式の udta 直下テキストアトム (©xxx: len(2) + lang(2) + text) */
function readQuickTimeText(buf: Buffer, atom: Atom): string | undefined {
  const len = readU16(buf, atom.dataStart, atom.end);
  const textStart = atom.dataStart + 4;
  if (len === undefined || textStart + len > atom.end) { return undefined; }
  return buf.toString('utf-8', textStart, textStart + len);
}

function readUdtaTags(buf: Buffer, udta: Atom): [string, string][] {
  return childAtoms(buf, udta).flatMap((atom): [string, string][] => {
    if (atom.type === 'meta') { return readMetaTags(buf, atom); }
    if (atom.type.charCodeAt(0) === 0xa9) {
      const text = readQuickTimeText(buf, atom);
      return text === undefined ? [] : [[TAG_KEY_NAMES[atom.type] ?? atom.type, text]];
    }
    return [];
  });
}

function readTags(buf: Buffer, moov: Range): Map<string, string> {
  const entries = childAtoms(buf, moov).flatMap((atom) => {
    if (atom.type === 'udta') { return readUdtaTags(buf, atom); }
    if (atom.type === 'meta') { return readMetaTags(buf, atom); }
    return [];
  });
  // 同じキーが複数あれば先勝ち（Map は後勝ちなので逆順で渡す）
  return new Map([...entries].reverse());
}

// ---- 映像トラック ----

function readFrameCount(buf: Buffer, stbl: Atom | undefined): number | undefined {
  const stsz = findChild(buf, stbl, 'stsz');
  // fullbox(4) + sample_size(4) + sample_count(4)
  if (stsz) { return readU32(buf, stsz.dataStart + 8, stsz.end); }
  const stts = findChild(buf, stbl, 'stts');
  if (!stts) { return undefined; }
  const entryCount = readU32(buf, stts.dataStart + 4, stts.end) ?? 0;
  let total = 0;
  for (let i = 0; i < entryCount; i++) {
    const count = readU32(buf, stts.dataStart + 8 + i * 8, stts.end);
    if (count === undefined) { break; }
    total += count;
  }
  return total;
}

function readVideoTrack(buf: Buffer, trak: Atom): Mp4VideoInfo | undefined {
  const mdia = findChild(buf, trak, 'mdia');
  const hdlr = findChild(buf, mdia, 'hdlr');
  // fullbox(4) + pre_defined(4) + handler_type(4)
  if (!hdlr || hdlr.dataStart + 12 > hdlr.end
    || buf.toString('latin1', hdlr.dataStart + 8, hdlr.dataStart + 12) !== 'vide') {
    return undefined;
  }

  const stbl = findPath(buf, mdia, ['minf', 'stbl']);
  const stsd = findChild(buf, stbl, 'stsd');
  // fullbox(4) + entry_count(4) の後に最初の VisualSampleEntry
  const entry = stsd ? readAtomHeader(buf, stsd.dataStart + 8, stsd.end) : undefined;
  // reserved(6) + data_reference_index(2) + pre_defined/reserved(16) + width(2) + height(2)
  const width = entry ? readU16(buf, entry.dataStart + 24, entry.end) : undefined;
  const height = entry ? readU16(buf, entry.dataStart + 26, entry.end) : undefined;

  const time = readTimescaleDuration(buf, findChild(buf, mdia, 'mdhd'));
  const durationSec = time ? time.duration / time.timescale : undefined;
  const frameCount = readFrameCount(buf, stbl);
  const fps = durationSec && frameCount ? round(frameCount / durationSec, 3) : undefined;

  return {
    width: width || undefined,
    height: height || undefined,
    durationSec: durationSec !== undefined ? round(durationSec, 3) : undefined,
    frameCount,
    fps,
    codec: entry?.type,
  };
}

function readVideoInfo(buf: Buffer, moov: Range): Mp4VideoInfo | undefined {
  const video = childAtoms(buf, moov)
    .filter((a) => a.type === 'trak')
    .map((trak) => readVideoTrack(buf, trak))
    .find((info): info is Mp4VideoInfo => info !== undefined);
  if (!video || video.durationSec !== undefined) { return video; }

  // トラック側に長さが無ければ mvhd から補う
  const time = readTimescaleDuration(buf, findChild(buf, moov, 'mvhd'));
  return time ? { ...video, durationSec: round(time.duration / time.timescale, 3) } : video;
}

// ---- 公開 API ----

/**
 * moov アトム（ヘッダ込み）のバッファを解析する。
 * 壊れたアトムは無視し、読める範囲の情報だけを返す。
 */
export function parseMoovBuffer(buf: Buffer): Mp4Metadata {
  const moov = readAtomHeader(buf, 0, buf.length);
  if (!moov || moov.type !== 'moov') {
    return { tags: new Map() };
  }
  return { tags: readTags(buf, moov), video: readVideoInfo(buf, moov) };
}

function isPrintableType(type: string): boolean {
  return /^[\x20-\x7e\xa9]{4}$/.test(type);
}

/**
 * トップレベルアトムのヘッダ (先頭 8〜16 バイト) を読む。
 * remaining はファイル内でこのアトム以降に残っているバイト数。
 */
function readTopLevelHeader(header: Buffer, remaining: number): { type: string; size: number } | undefined {
  if (header.length < 8) { return undefined; }
  const type = header.toString('latin1', 4, 8);
  if (!isPrintableType(type)) { return undefined; }
  const size32 = header.readUInt32BE(0);
  if (size32 === 1 && header.length < 16) { return undefined; }
  const size = size32 === 0 ? remaining
    : size32 === 1 ? Number(header.readBigUInt64BE(8))
    : size32;
  const headerSize = size32 === 1 ? 16 : 8;
  return size >= headerSize && size <= remaining ? { type, size } : undefined;
}

/** 指定範囲を読み切る（fd.read は要求より少なく返すことがある） */
async function readFully(fd: fs.promises.FileHandle, position: number, length: number): Promise<Buffer> {
  const buf = Buffer.alloc(length);
  let filled = 0;
  while (filled < length) {
    const { bytesRead } = await fd.read(buf, filled, length - filled, position + filled);
    if (bytesRead === 0) { break; }
    filled += bytesRead;
  }
  return buf.subarray(0, filled);
}

/**
 * MP4 ファイルからメタデータを読み取る。
 * トップレベルのアトムヘッダを seek でたどり、moov だけを読み込む（mdat は読まない）。
 */
export async function readMp4Metadata(filePath: string): Promise<Mp4Metadata> {
  const fd = await fs.promises.open(filePath, 'r');
  try {
    const { size: fileSize } = await fd.stat();
    const header = Buffer.alloc(16);
    let offset = 0;

    while (offset + 8 <= fileSize) {
      const { bytesRead } = await fd.read(header, 0, 16, offset);
      const atom = readTopLevelHeader(header.subarray(0, bytesRead), fileSize - offset);
      if (!atom) {
        // 先頭が読めなければ MP4 ではない。途中で壊れている（書き込み途中など）なら走査を打ち切る
        if (offset === 0) { throw new Error('Not a valid MP4 file'); }
        break;
      }
      const { type, size } = atom;

      if (type === 'moov') {
        if (size > MAX_MOOV_SIZE) {
          throw new Error('MP4 moov atom is too large');
        }
        return parseMoovBuffer(await readFully(fd, offset, size));
      }
      offset += size;
    }
    throw new Error('Not a valid MP4 file (moov atom not found)');
  } finally {
    await fd.close();
  }
}

function toJsonString(value: unknown): string {
  if (typeof value === 'string') { return value; }
  if (value !== null && typeof value === 'object') { return JSON.stringify(value); }
  return '';
}

function parseCommentJson(comment: string | undefined): Record<string, unknown> | undefined {
  if (!comment) { return undefined; }
  try {
    const parsed: unknown = JSON.parse(comment);
    return parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)
      ? parsed as Record<string, unknown>
      : undefined;
  } catch {
    return undefined;
  }
}

/**
 * MP4 のタグから ComfyUI の prompt (API 形式) / workflow (UI 形式) を取り出す。
 * `prompt` / `workflow` キーが直接あればそれを優先し、無ければ `comment` の JSON を見る。
 * prompt は文字列 (二重 JSON) でもオブジェクトでも、JSON 文字列に揃えて返す。
 */
export function extractComfyUIFromMp4Tags(tags: ReadonlyMap<string, string>): ComfyUIRawData {
  const comment = parseCommentJson(tags.get('comment'));
  return {
    rawPrompt: tags.get('prompt') || toJsonString(comment?.prompt),
    rawWorkflow: tags.get('workflow') || toJsonString(comment?.workflow),
  };
}
