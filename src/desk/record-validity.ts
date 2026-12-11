import { createHash } from 'node:crypto';
import { readBoard, type Board } from './assembly.js';
import { LAYERS, type Intake, type Layer } from './intake.js';
import type { Outcome } from './trials.js';
import type { InspectionNote } from './reinspection.js';
import { physicalIdOfRaw } from '../sheet.js';

/** 当前板面的规范化签名：版号、范围与必须拼装的部件号共同决定旧记录是否适用。 */
export interface BoardSignature {
  edition: number;
  width: number;
  height: number;
  required: Record<Layer, number[]>;
  hash: string;
}

export function boardSignature(rawBoard: Board): BoardSignature {
  const board = readBoard(rawBoard);
  const required = Object.fromEntries(LAYERS.map(layer =>
    [layer, [...board.required[layer]!].sort((a, b) => a - b)])) as Record<Layer, number[]>;
  const hash = createHash('sha256')
    .update(JSON.stringify({edition: board.edition, width: board.width, height: board.height, required}))
    .digest('hex');
  return {edition: board.edition, width: board.width, height: board.height, required, hash};
}

/** 原始字节摘要 → 编码无关实物身份 的索引，用于跨编码对照旧记录。 */
export class FingerprintIndex {
  private readonly byDigest = new Map<string, string>();

  addRaw(raw: Buffer): this {
    const digest = createHash('sha256').update(raw).digest('hex');
    let physical: string;
    try {
      physical = physicalIdOfRaw(raw);
    } catch {
      physical = 'raw:' + digest;
    }
    this.byDigest.set(digest, physical);
    return this;
  }

  addMapping(digest: string, physical: string): this {
    this.byDigest.set(digest, physical);
    return this;
  }

  physicalForDigest(digest: string): string | null {
    return this.byDigest.get(digest) ?? null;
  }
}

export interface RecordVerdict {
  id: string;
  layer: Layer;
  piece: number;
  inspector: string;
  observation: 'accept' | 'hold';
  checkedIndex: number;
  /** 旧记录能否继续作为当前板面/来件的依据。 */
  reusable: boolean;
  /** 旧记录针对的实物与当前选中实物是否同一件（允许编码不同）。 */
  physicalMatchesCurrent: boolean;
  /** 旧记录的核查动作是否就是本轮试贴中那条已接受的复检动作（字节级一致）。 */
  matchesCurrentRound: boolean;
  /** 旧记录形成时的板面是否就是当前板面；未知为 null。 */
  boardApplies: boolean | null;
  physical: string | null;
  reasons: string[];
}

export interface CurrentRecordContext {
  board: Board;
  participant: string;
  outcome: Pick<Outcome, 'accepted'>;
  selected?: Intake['selected'];
  index?: FingerprintIndex;
  /** 旧记录形成时使用的板面；提供后才会做板面适用性判定。 */
  legacyBoard?: Board;
}

function currentPhysical(ctx: CurrentRecordContext, layer: Layer): string | null {
  const admitted = ctx.selected?.[layer];
  if (!admitted) {
    return null;
  }
  return admitted.physical;
}

/**
 * 逐条评估旧复检单能否沿用到当前试贴：
 * 只有板面签名一致、所核实物仍是当前来件（编码可不同）、结论为 accept 的记录
 * 才能作为历史依据；它是否直接满足本轮展示资格，还要看是否对应当轮复检动作。
 */
export function evaluateLegacyRecords(ctx: CurrentRecordContext, notes: readonly InspectionNote[]): RecordVerdict[] {
  const currentBoard = boardSignature(ctx.board);
  const legacyBoard = ctx.legacyBoard ? boardSignature(ctx.legacyBoard) : null;
  const boardApplies = legacyBoard ? legacyBoard.hash === currentBoard.hash : null;
  const actionByIndex = new Map(ctx.outcome.accepted.map(action => [action.index, action]));
  const result: RecordVerdict[] = [];

  for (const note of notes) {
    const reasons: string[] = [];
    if (boardApplies === false && legacyBoard) {
      reasons.push(`板面已变更：旧记录针对版号 ${legacyBoard.edition}（签名 ${legacyBoard.hash.slice(0, 12)}），当前为版号 ${currentBoard.edition}（签名 ${currentBoard.hash.slice(0, 12)}）`);
    }
    const notePhysical = ctx.index?.physicalForDigest(note.lotFingerprint) ?? null;
    const wantedPhysical = currentPhysical(ctx, note.layer);
    const physicalMatchesCurrent = notePhysical !== null && wantedPhysical !== null && notePhysical === wantedPhysical;
    if (boardApplies !== false) {
      if (wantedPhysical && notePhysical && !physicalMatchesCurrent) {
        reasons.push(`来件已替换：收件层 ${note.layer}#${note.piece} 的旧复检针对实物 ${notePhysical.slice(0, 12)}，当前试贴采用实物 ${wantedPhysical.slice(0, 12)}`);
      } else if (wantedPhysical && !notePhysical) {
        reasons.push('旧复检的原件摘要无法对照到任何已知实物来源');
      }
    }

    const action = actionByIndex.get(note.checkedIndex);
    let matchesCurrentRound = false;
    if (!action) {
      reasons.push(`旧复检引用的试贴动作 #${note.checkedIndex} 不属于本轮试贴记录，属于另一轮完成的试贴`);
    } else if (action.layer !== note.layer || action.piece !== note.piece) {
      reasons.push(`旧复检动作 #${note.checkedIndex} 核查的是 ${action.layer}#${action.piece}，与单据 ${note.layer}#${note.piece} 不一致`);
    } else if (action.kind !== 'review') {
      reasons.push(`动作 #${note.checkedIndex} 不是复检动作`);
    } else if (action.fingerprint !== note.lotFingerprint) {
      if (physicalMatchesCurrent) {
        reasons.push('编码已更替：旧复检绑定旧编码原件摘要，本轮试贴采用新编码同一件实物，需在本轮重新独立复检');
      } else {
        reasons.push('旧复检绑定的原件摘要与本轮试贴采用的来件不一致');
      }
    } else {
      matchesCurrentRound = true;
    }

    const selfInspection = note.inspector === ctx.participant;
    if (selfInspection) {
      reasons.push('试贴员不能批准自己的复检单');
    }
    if (note.observation === 'hold') {
      reasons.push(`旧复检结论为扣留：${note.comment}`);
    }

    // 能否作为当前依据，只取决于板面是否仍适用、所核实物是否仍是当前来件、
    // 以及记录本身是否为独立的 accept 结论；是否直接满足本轮展示资格另看 matchesCurrentRound。
    const reusable = note.observation === 'accept'
      && !selfInspection
      && boardApplies !== false
      && physicalMatchesCurrent;

    result.push({
      id: note.id, layer: note.layer, piece: note.piece, inspector: note.inspector,
      observation: note.observation, checkedIndex: note.checkedIndex,
      reusable, physicalMatchesCurrent, matchesCurrentRound, boardApplies,
      physical: notePhysical, reasons,
    });
  }
  return result;
}

/** 只保留可作为当前依据的旧单（其余连同原因返回给负责人追查）。 */
export function partitionLegacyRecords(verdicts: readonly RecordVerdict[], notes: readonly InspectionNote[]) {
  const reusableIds = new Set(verdicts.filter(v => v.reusable).map(v => v.id));
  return {
    reusable: notes.filter(note => reusableIds.has(note.id)),
    blocked: verdicts.filter(v => !v.reusable),
  };
}
