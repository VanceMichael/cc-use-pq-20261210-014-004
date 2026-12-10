import { createHash } from 'node:crypto';
import type { Assembly } from './assembly.js';
import { LAYERS, type Layer } from './intake.js';

export interface Tryout {
  index: number;
  participant: string;
  kind: 'place' | 'remove' | 'review';
  layer: Layer;
  piece: number;
  fingerprint: string;
}

interface Refusal {
  index: number;
  reason: 'different-participant' | 'unknown-piece' | 'wrong-copy'
    | 'support-not-placed' | 'piece-still-supporting' | 'already-placed' | 'not-placed' | 'not-reviewed';
}

export interface Outcome {
  confirmed: boolean;
  accepted: Tryout[];
  refused: Refusal[];
  waiting: {layer: Layer; piece: number; wanted: 'place' | 'review'}[];
  fingerprint: string;
}

function readTryout(entry: Tryout, previous: number) {
  const {index, participant, kind, layer, piece, fingerprint} = entry;
  if (!Number.isInteger(index) || index <= previous || index > 1_000_000
      || !/^[a-z][a-z0-9-]{0,31}$/.test(participant)
      || !(['place','remove','review'] as const).includes(kind)
      || !LAYERS.includes(layer) || !Number.isInteger(piece) || piece < 1 || piece > 65535
      || !/^[0-9a-f]{64}$/.test(fingerprint)) {
    throw new RangeError('试贴记录格式或次序不符');
  }
  return {index, participant, kind, layer, piece, fingerprint};
}

export function verifyTryout(plan: Assembly, participant: string, log: Tryout[]): Outcome {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(participant) || !Array.isArray(log) || log.length > 1000) {
    throw new RangeError('试贴记录太多或试贴员标识无效');
  }
  const known = new Map(plan.placements.map(x => [x.layer + '/' + x.id, x]));
  const placed = new Map<string, boolean>();
  const accepted: Tryout[] = [];
  const refused: Refusal[] = [];
  let previous = 0;
  for (const raw of log) {
    const item = readTryout(raw,previous);
    previous = item.index;
    const key = item.layer + '/' + item.piece;
    const target = known.get(key);
    let reason: Refusal['reason'] | undefined;
    if (item.participant !== participant) {
      reason = 'different-participant';
    } else if (!target) {
      reason = 'unknown-piece';
    } else if (item.fingerprint !== target.origin) {
      reason = 'wrong-copy';
    } else if (item.kind === 'place') {
      const below = LAYERS[LAYERS.indexOf(target.layer)-1];
      if (placed.has(key)) {
        reason = 'already-placed';
      } else if (below && !placed.has(below + '/' + target.under)) {
        reason = 'support-not-placed';
      } else {
        placed.set(key,false);
      }
    } else if (!placed.has(key)) {
      reason = 'not-placed';
    } else if (item.kind === 'remove') {
      const above = LAYERS[LAYERS.indexOf(target.layer)+1];
      if (above && plan.placements.some(p => p.layer === above && p.under === target.id && placed.has(p.layer + '/' + p.id))) {
        reason = 'piece-still-supporting';
      } else {
        placed.delete(key);
      }
    } else {
      placed.set(key,true);
    }
    if (reason) {
      refused.push({index:item.index,reason});
    } else {
      accepted.push(item);
    }
  }
  const waiting: Outcome['waiting'] = [];
  for (const piece of plan.placements) {
    const value = placed.get(piece.layer + '/' + piece.id);
    if (value !== true) {
      waiting.push({layer:piece.layer,piece:piece.id,wanted:value===false?'review':'place'});
    }
  }
  const report = {confirmed:plan.approved && waiting.length===0 && refused.length===0, accepted, refused, waiting};
  return {...report, fingerprint:createHash('sha256').update(JSON.stringify(report)).digest('hex')};
}
