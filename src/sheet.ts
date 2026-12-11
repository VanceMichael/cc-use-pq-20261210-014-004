import { createHash } from 'node:crypto';
import { deflateSync, inflateSync } from 'node:zlib';

const MAGIC = Buffer.from('SKT1');
const MAGIC_V2 = Buffer.from('SKT2');
const HEADER = 11;
const HEADER_V2 = 11;
const ROW = 14;
const DIGEST = 32;
const MAX_PIECES = 512;

const CODEC_DELTA = 1;
const CODEC_DEFLATE = 2;

export interface Piece {
  id: number;
  x: number;
  y: number;
  width: number;
  height: number;
  under: number;
}
export interface Sheet {
  edition: number;
  layer: 'A' | 'B' | 'C';
  pieces: Piece[];
}

function integer(value: number, label: string, minimum: number, maximum: number) {
  if (!Number.isInteger(value) || value < minimum || value > maximum) {
    throw new RangeError(label + ' 超出允许范围');
  }
  return value;
}

function verifyPieces(pieces: Piece[]) {
  integer(pieces.length, '部件数量', 1, MAX_PIECES);
  const ids = new Set<number>();
  for (const piece of pieces) {
    integer(piece.id, '部件编号', 1, 65535);
    integer(piece.x, '横坐标', -2048, 2048);
    integer(piece.y, '纵坐标', -2048, 2048);
    integer(piece.width, '部件宽度', 1, 2048);
    integer(piece.height, '部件高度', 1, 2048);
    integer(piece.under, '底层部件编号', 0, 65535);
    if (ids.has(piece.id)) {
      throw new RangeError('部件编号重复');
    }
    ids.add(piece.id);
  }
}

function digest(body: Buffer) {
  return createHash('sha256').update(body).digest();
}

export function sha256Hex(body: Buffer | string) {
  return createHash('sha256').update(body).digest('hex');
}

export function packSheet(sheet: Sheet): Buffer {
  integer(sheet.edition, '版号', 1, 65535);
  const index = ['A', 'B', 'C'].indexOf(sheet.layer);
  integer(index, '贴纸层次', 0, 2);
  verifyPieces(sheet.pieces);
  const body = Buffer.alloc(HEADER + ROW * sheet.pieces.length);
  MAGIC.copy(body);
  body.writeUInt16LE(sheet.edition, 4);
  body.writeUInt8(index, 6);
  body.writeUInt16LE(sheet.pieces.length, 7);
  body.writeUInt16LE(ROW, 9);
  for (const [pos, piece] of sheet.pieces.entries()) {
    const start = HEADER + pos * ROW;
    body.writeUInt16LE(piece.id, start);
    body.writeInt16LE(piece.x, start + 2);
    body.writeInt16LE(piece.y, start + 4);
    body.writeUInt16LE(piece.width, start + 6);
    body.writeUInt16LE(piece.height, start + 8);
    body.writeUInt16LE(piece.under, start + 10);
  }
  return Buffer.concat([body, digest(body)]);
}

function zigzagEncode(value: number) {
  return (value << 1) ^ (value >> 31);
}

function zigzagDecode(value: number) {
  return (value >>> 1) ^ -(value & 1);
}

function writeVarint(target: number[], value: number) {
  let v = value >>> 0;
  while (v >= 0x80) {
    target.push((v & 0x7f) | 0x80);
    v = Math.floor(v / 128);
  }
  target.push(v);
}

function readVarint(source: Buffer, cursor: { position: number }) {
  let result = 0;
  let shift = 0;
  for (let bytes = 0; bytes < 5; bytes++) {
    if (cursor.position >= source.length) {
      throw new RangeError('紧凑贴纸记录在变长整数处截断');
    }
    const byte = source[cursor.position++]!;
    result |= (byte & 0x7f) << shift;
    if ((byte & 0x80) === 0) {
      return result >>> 0;
    }
    shift += 7;
  }
  throw new RangeError('紧凑贴纸的变长整数过长');
}

interface CompactOptions {
  codec?: 'delta' | 'deflate';
}

/**
 * 紧凑贴纸层（SKT2）：格线坐标等重复字段按部件顺序做差值变长编码，
 * 可选再经 deflate 去除网格重复。语义与 SKT1 完全一致，openSheet 可自动识别。
 */
export function packCompactSheet(sheet: Sheet, options: CompactOptions = {}): Buffer {
  integer(sheet.edition, '版号', 1, 65535);
  const index = ['A', 'B', 'C'].indexOf(sheet.layer);
  integer(index, '贴纸层次', 0, 2);
  verifyPieces(sheet.pieces);
  const useDeflate = options.codec !== 'delta';
  const streamBytes: number[] = [];
  let previous = { id: 0, x: 0, y: 0, width: 0, height: 0, under: 0 };
  for (const piece of sheet.pieces) {
    const fields: Array<[number, number]> = [
      [piece.id, previous.id],
      [piece.x, previous.x],
      [piece.y, previous.y],
      [piece.width, previous.width],
      [piece.height, previous.height],
      [piece.under, previous.under],
    ];
    for (const [current, before] of fields) {
      writeVarint(streamBytes, zigzagEncode(current - before));
    }
    previous = piece;
  }
  const stream = Buffer.from(streamBytes);
  const payload = useDeflate ? deflateSync(stream) : stream;
  const codec = useDeflate ? CODEC_DEFLATE : CODEC_DELTA;
  const body = Buffer.concat([
    MAGIC_V2,
    Buffer.from([
      sheet.edition & 0xff, (sheet.edition >> 8) & 0xff,
      index,
      sheet.pieces.length & 0xff, (sheet.pieces.length >> 8) & 0xff,
      codec,
      0,
    ]),
    payload,
  ]);
  return Buffer.concat([body, digest(body)]);
}

export const packSheetV2 = packCompactSheet;

export function sniffSheetEncoding(file: Buffer): 'SKT1' | 'SKT2' | null {
  if (file.length < 4) {
    return null;
  }
  const magic = file.subarray(0, 4);
  if (magic.equals(MAGIC)) {
    return 'SKT1';
  }
  if (magic.equals(MAGIC_V2)) {
    return 'SKT2';
  }
  return null;
}

function openSheetV1(file: Buffer): Sheet {
  if (file.length < HEADER + ROW + DIGEST || !file.subarray(0, 4).equals(MAGIC)) {
    throw new RangeError('缺少完整的贴纸层文件头');
  }
  const count = integer(file.readUInt16LE(7), '部件数量', 1, MAX_PIECES);
  const size = HEADER + count * ROW;
  if (file.readUInt16LE(9) !== ROW || file.length !== size + DIGEST) {
    throw new RangeError('贴纸层记录长度不符');
  }
  if (!digest(file.subarray(0, size)).equals(file.subarray(size))) {
    throw new RangeError('贴纸层文件摘要不符');
  }
  const edition = integer(file.readUInt16LE(4), '版号', 1, 65535);
  const index = integer(file[6]!, '贴纸层次', 0, 2);
  const layers = ['A', 'B', 'C'] as const;
  const pieces: Piece[] = [];
  for (let pos = HEADER; pos < size; pos += ROW) {
    if (file.readUInt16LE(pos + 12) !== 0) {
      throw new RangeError('发现不支持的部件格式标记');
    }
    pieces.push({
      id: file.readUInt16LE(pos), x: file.readInt16LE(pos + 2), y: file.readInt16LE(pos + 4),
      width: file.readUInt16LE(pos + 6), height: file.readUInt16LE(pos + 8),
      under: file.readUInt16LE(pos + 10),
    });
  }
  verifyPieces(pieces);
  return { edition, layer: layers[index]!, pieces };
}

function openSheetV2(file: Buffer): Sheet {
  if (file.length < HEADER_V2 + 1 + DIGEST || !file.subarray(0, 4).equals(MAGIC_V2)) {
    throw new RangeError('缺少完整的紧凑贴纸层文件头');
  }
  const size = file.length - DIGEST;
  if (!digest(file.subarray(0, size)).equals(file.subarray(size))) {
    throw new RangeError('紧凑贴纸层文件摘要不符');
  }
  const edition = integer(file.readUInt16LE(4), '版号', 1, 65535);
  const index = integer(file[6]!, '贴纸层次', 0, 2);
  const count = integer(file.readUInt16LE(7), '部件数量', 1, MAX_PIECES);
  const codec = file[9]!;
  if (codec !== CODEC_DELTA && codec !== CODEC_DEFLATE) {
    throw new RangeError('不支持的紧凑贴纸编码');
  }
  if (file[10] !== 0) {
    throw new RangeError('发现不支持的紧凑层格式标记');
  }
  const packed = file.subarray(HEADER_V2, size);
  let stream: Buffer;
  try {
    stream = codec === CODEC_DEFLATE ? inflateSync(packed) : Buffer.from(packed);
  } catch {
    throw new RangeError('紧凑贴纸层格线记录解压失败');
  }
  const pieces: Piece[] = [];
  const cursor = { position: 0 };
  let previous: Piece = { id: 0, x: 0, y: 0, width: 0, height: 0, under: 0 };
  for (let i = 0; i < count; i++) {
    const id = previous.id + zigzagDecode(readVarint(stream, cursor));
    const x = previous.x + zigzagDecode(readVarint(stream, cursor));
    const y = previous.y + zigzagDecode(readVarint(stream, cursor));
    const width = previous.width + zigzagDecode(readVarint(stream, cursor));
    const height = previous.height + zigzagDecode(readVarint(stream, cursor));
    const under = previous.under + zigzagDecode(readVarint(stream, cursor));
    const piece: Piece = { id, x, y, width, height, under };
    pieces.push(piece);
    previous = piece;
  }
  if (cursor.position !== stream.length) {
    throw new RangeError('紧凑贴纸层记录末尾有多余字节');
  }
  verifyPieces(pieces);
  const layers = ['A', 'B', 'C'] as const;
  return { edition, layer: layers[index]!, pieces };
}

export function openSheet(file: Buffer): Sheet {
  const magic = file.subarray(0, 4);
  if (magic.equals(MAGIC)) {
    return openSheetV1(file);
  }
  if (magic.equals(MAGIC_V2)) {
    return openSheetV2(file);
  }
  throw new RangeError('缺少完整的贴纸层文件头');
}

/**
 * 与编码无关的实物身份：把层语义规范化（部件按编号排序、固定字段序）后取摘要。
 * 同一套贴纸无论用 SKT1 还是 SKT2 投递，physicalId 都相同。
 */
export function canonicalSheetBody(sheet: Sheet): Buffer {
  integer(sheet.edition, '版号', 1, 65535);
  const index = ['A', 'B', 'C'].indexOf(sheet.layer);
  integer(index, '贴纸层次', 0, 2);
  verifyPieces(sheet.pieces);
  const sorted = [...sheet.pieces].sort((a, b) => a.id - b.id);
  const body = Buffer.alloc(HEADER + ROW * sorted.length);
  MAGIC.copy(body);
  body.writeUInt16LE(sheet.edition, 4);
  body.writeUInt8(index, 6);
  body.writeUInt16LE(sorted.length, 7);
  body.writeUInt16LE(ROW, 9);
  for (const [pos, piece] of sorted.entries()) {
    const start = HEADER + pos * ROW;
    body.writeUInt16LE(piece.id, start);
    body.writeInt16LE(piece.x, start + 2);
    body.writeInt16LE(piece.y, start + 4);
    body.writeUInt16LE(piece.width, start + 6);
    body.writeUInt16LE(piece.height, start + 8);
    body.writeUInt16LE(piece.under, start + 10);
  }
  return body;
}

export function sheetPhysicalId(sheet: Sheet): string {
  return digest(canonicalSheetBody(sheet)).toString('hex');
}

export function physicalIdOfRaw(raw: Buffer): string {
  return sheetPhysicalId(openSheet(raw));
}

/** 部件几何签名：用于判断同一收件号下两件内容是否真的不同。 */
export function pieceGeometryHash(sheet: Sheet): string {
  const ordered = [...sheet.pieces]
    .sort((a, b) => a.id - b.id)
    .map(p => [p.id, p.x, p.y, p.width, p.height, p.under].join(','))
    .join('|');
  return sha256Hex(ordered);
}
