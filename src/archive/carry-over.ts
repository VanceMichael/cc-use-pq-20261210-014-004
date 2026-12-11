import { reopenReceipt } from './kit-receipt.js';
import { evaluateLegacyRecords, FingerprintIndex, type RecordVerdict } from '../desk/record-validity.js';
import type { InspectionNote } from '../desk/reinspection.js';

export interface LegacyRecordSet {
  label?: string;
  notes: InspectionNote[];
  /** 旧记录形成时的完整凭据；提供后可核对旧板面与旧动作谱系。 */
  receipt?: Buffer;
}

export interface CarryOverSetReport {
  label: string;
  legacyReceipt: string | null;
  legacyEdition: number | null;
  verdicts: RecordVerdict[];
}

export interface CarryOverReport {
  current: {receipt: string; edition: number; participant: string};
  sets: CarryOverSetReport[];
  /** 所有被判定仍可作为当前依据的旧单（按集合顺序）。 */
  reusableNotes: Array<{set: string; note: InspectionNote; verdict: RecordVerdict}>;
  blocked: Array<{set: string; verdict: RecordVerdict}>;
}

/**
 * 把历史复检单放到当前试贴凭据的语境中逐条裁决：
 * 板面签名、当前来件实物、当轮动作谱系与独立人员全部核对后，
 * 只有确实适用当前板面和来件的旧记录才能继续作为依据。
 */
export function evaluateCarryOver(currentReceipt: Buffer, legacySets: readonly LegacyRecordSet[]): CarryOverReport {
  const current = reopenReceipt(currentReceipt);
  const index = new FingerprintIndex();
  for (const env of current.sources) {
    index.addRaw(env.raw);
  }
  const sets: CarryOverSetReport[] = [];
  const reusableNotes: CarryOverReport['reusableNotes'] = [];
  const blocked: CarryOverReport['blocked'] = [];

  for (const [i, set] of legacySets.entries()) {
    const label = set.label ?? `legacy-${i + 1}`;
    let legacyBoard = current.board;
    let legacyReceipt: string | null = null;
    let legacyEdition: number | null = null;
    if (set.receipt) {
      const openedLegacy = reopenReceipt(set.receipt);
      legacyBoard = openedLegacy.board;
      legacyReceipt = openedLegacy.receipt;
      legacyEdition = openedLegacy.board.edition;
      for (const env of openedLegacy.sources) {
        index.addRaw(env.raw);
      }
    }
    const verdicts = evaluateLegacyRecords({
      board: current.board,
      participant: current.participant,
      outcome: current.outcome,
      selected: current.intake.selected,
      index,
      legacyBoard,
    }, set.notes);
    sets.push({label, legacyReceipt, legacyEdition, verdicts});
    for (const [j, verdict] of verdicts.entries()) {
      const note = set.notes[j]!;
      if (verdict.reusable) {
        reusableNotes.push({set: label, note, verdict});
      } else {
        blocked.push({set: label, verdict});
      }
    }
  }

  return {
    current: {receipt: current.receipt, edition: current.board.edition, participant: current.participant},
    sets, reusableNotes, blocked,
  };
}
