import { LAYERS, type Intake, type Layer } from './intake.js';
import type { Piece } from '../sheet.js';

export interface Board {
  edition: number;
  width: number;
  height: number;
  required: Record<Layer, number[]>;
}

interface Placement extends Piece {
  layer: Layer;
  origin: string;
}

interface Rejection {
  layer: Layer;
  id: number;
  reason: 'outside-board' | 'unknown-piece' | 'missing-piece' | 'same-layer-overlap' |
          'wrong-support' | 'support-missing' | 'support-disjoint' | 'base-has-support';
  other?: number;
}

export interface Assembly {
  edition: number;
  approved: boolean;
  placements: Placement[];
  rejected: Rejection[];
}

function readIdList(raw: unknown, layer: Layer) {
  if (!Array.isArray(raw) || !raw.length || raw.length > 128
      || raw.some(n => !Number.isInteger(n) || n < 1 || n > 65535) || new Set(raw).size !== raw.length) {
    throw new RangeError('展台指定部件无效：' + layer);
  }
  return [...raw].sort((a,b) => a-b) as number[];
}

export function readBoard(raw: Board): Board {
  const {edition, width, height, required} = raw;
  if (!Number.isInteger(edition) || edition < 1 || edition > 65535
      || [width,height].some(n => !Number.isInteger(n) || n < 1 || n > 2048) || !required) {
    throw new RangeError('展台版号或范围无效');
  }
  const layers = Object.fromEntries(LAYERS.map(layer => [layer, readIdList(required[layer], layer)])) as Board['required'];
  return {edition,width,height,required:layers};
}

export function overlaps(a: Piece, b: Piece) {
  return a.x < b.x+b.width && b.x < a.x+a.width && a.y < b.y+b.height && b.y < a.y+a.height;
}

export function assemblyPlan(intake: Intake, rawBoard: Board): Assembly {
  const board = readBoard(rawBoard);
  if (intake.edition !== board.edition) {
    throw new RangeError('到件核验与展台版号不一致');
  }
  const rejected: Rejection[] = [];
  const placements: Placement[] = [];
  let previous = new Map<number, Placement>();
  for (const [level, layer] of LAYERS.entries()) {
    const catalog = new Set(board.required[layer]);
    const incoming = intake.selected[layer];
    const candidates: Piece[] = [];
    const present = new Set<number>();
    for (const piece of incoming?.sheet.pieces ?? []) {
      if (!catalog.has(piece.id)) {
        rejected.push({layer,id:piece.id,reason:'unknown-piece'});
        continue;
      }
      present.add(piece.id);
      if (piece.x < 0 || piece.y < 0 || piece.x+piece.width > board.width || piece.y+piece.height > board.height) {
        rejected.push({layer,id:piece.id,reason:'outside-board'});
        continue;
      }
      const anchor = previous.get(piece.under);
      if (level === 0 && piece.under) {
        rejected.push({layer,id:piece.id,reason:'base-has-support'});
      } else if (level > 0 && !board.required[LAYERS[level-1]!].includes(piece.under)) {
        rejected.push({layer,id:piece.id,reason:'wrong-support',other:piece.under});
      } else if (level > 0 && !anchor) {
        rejected.push({layer,id:piece.id,reason:'support-missing',other:piece.under});
      } else if (anchor && !overlaps(anchor,piece)) {
        rejected.push({layer,id:piece.id,reason:'support-disjoint',other:anchor.id});
      } else {
        candidates.push(piece);
      }
    }
    for (const id of catalog) {
      if (!present.has(id)) {
        rejected.push({layer,id,reason:'missing-piece'});
      }
    }
    const valid = new Map<number, Placement>();
    for (const piece of candidates) {
      const collision = candidates.filter(x => x.id !== piece.id && overlaps(x,piece)).sort((a,b) => a.id-b.id)[0];
      if (collision) {
        rejected.push({layer,id:piece.id,reason:'same-layer-overlap',other:collision.id});
      } else {
        valid.set(piece.id, {...piece,layer,origin:incoming!.fingerprint});
      }
    }
    placements.push(...[...valid.values()].sort((a,b) => a.id-b.id));
    previous = valid;
  }
  rejected.sort((a,b) => a.layer.localeCompare(b.layer, 'en') || a.id-b.id);
  return {edition:board.edition, approved:rejected.length===0, placements, rejected};
}
