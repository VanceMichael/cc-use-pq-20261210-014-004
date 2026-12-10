import { createHash } from 'node:crypto';

const MAGIC = Buffer.from('SKT1');
const HEADER = 11;
const ROW = 14;
const DIGEST = 32;
const MAX_PIECES = 512;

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

export function openSheet(file: Buffer): Sheet {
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
