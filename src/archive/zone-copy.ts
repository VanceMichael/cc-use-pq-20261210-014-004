import { createHash } from 'node:crypto';
import { resolveInspections, type InspectionNote, type ReviewGroup } from '../desk/reinspection.js';
import { evaluateLegacyRecords, FingerprintIndex, type RecordVerdict } from '../desk/record-validity.js';
import type { Assembly, Board } from '../desk/assembly.js';
import type { Layer } from '../desk/intake.js';
import type { Outcome, Tryout } from '../desk/trials.js';
import type { DamageRange, Ledger, SerialTrace } from './ledger.js';
import { openSheet, sheetPhysicalId, sniffSheetEncoding, sha256Hex as shaHex } from '../sheet.js';

const ZONE_MAGIC = Buffer.from('KZH1');
const HASH = 32;
const MAX_ZONE_BYTES = 4 * 1024 * 1024;
const MAX_DOC = 512 * 1024;
const MAX_PARTS = 96;

export interface ZoneObjectMeta {
  serial: string;
  layer: Layer;
  edition: number;
  digest: string;
  physical: string;
  encoding: 'SKT1' | 'SKT2' | 'RAW';
  bytes: number;
}

export interface ZonePlacement {
  layer: Layer;
  id: number;
  origin: string;
  under: number;
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface ZoneLegacySet {
  label: string;
  board: Board;
  notes: InspectionNote[];
  verdicts: RecordVerdict[];
}

export interface ZoneDocument {
  format: 'KZH1';
  zone: string;
  edition: number;
  board: Board;
  scope: {layers: Layer[]; serials: string[]};
  participant: string;
  currentReceipt: string | null;
  outcomeFingerprint: string;
  actions: Tryout[];
  notes: InspectionNote[];
  placements: ZonePlacement[];
  objects: ZoneObjectMeta[];
  goodPieces: Array<{layer: Layer; piece: number; inspection: string; inspector: string; checkedIndex: number}>;
  conflicts: SerialTrace[];
  damagedRanges: DamageRange[];
  legacySets: ZoneLegacySet[];
}

export interface ZoneExportInput {
  zone: string;
  board: Board;
  participant: string;
  outcome: Outcome;
  plan: Assembly;
  /** 本负责区域内、本次试贴实际采用的来件原件（字节须与动作 fingerprint 一致）。 */
  sources: Array<{serial: string; claimedLayer: Layer; claimedEdition: number; raw: Buffer}>;
  /** 本区域被接受的试贴动作（通常是 outcome.accepted 的区域子集）。 */
  actions: Tryout[];
  notes: InspectionNote[];
  ledger?: Ledger;
  conflictSerials?: string[];
  legacySets?: ZoneLegacySet[];
  currentReceipt?: string | null;
}

class ZoneReader {
  position = 0;
  constructor(private readonly data: Buffer) {}
  take(size: number): Buffer {
    if (!Number.isInteger(size) || size < 0 || size > this.data.length - this.position) {
      throw new RangeError('区域交接件在字节 ' + this.position + ' 处截断');
    }
    const range = this.data.subarray(this.position, this.position + size);
    this.position += size;
    return range;
  }
  u8() { return this.take(1)[0]!; }
  u16() { return this.take(2).readUInt16LE(); }
  u32() { return this.take(4).readUInt32LE(); }
  bytes() { const size = this.u32(); return this.take(size); }
}

function validateZoneName(zone: string) {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(zone)) {
    throw new RangeError('负责区域标记无效');
  }
  return zone;
}

function sha(data: Buffer) {
  return createHash('sha256').update(data).digest();
}

export function exportZoneHandover(input: ZoneExportInput): Buffer {
  const zone = validateZoneName(input.zone);
  if (!input.sources.length || input.sources.length > MAX_PARTS) {
    throw new RangeError('区域交接需要 1 到 96 件本区域来件');
  }
  if (!Array.isArray(input.actions) || input.actions.length > 1000 || !Array.isArray(input.notes)) {
    throw new RangeError('区域试贴动作或复检单无效');
  }
  const scopeLayers = [...new Set(input.sources.map(s => s.claimedLayer))].sort();
  const scopeSerials = [...new Set(input.sources.map(s => s.serial))].sort();
  const placements: ZonePlacement[] = input.plan.placements
    .filter(p => scopeLayers.includes(p.layer))
    .map(p => ({layer: p.layer, id: p.id, origin: p.origin, under: p.under,
      x: p.x, y: p.y, width: p.width, height: p.height}));
  const objects: ZoneObjectMeta[] = input.sources.map(source => {
    const digest = shaHex(source.raw);
    const encoding: ZoneObjectMeta['encoding'] = sniffSheetEncoding(source.raw) ?? 'RAW';
    let physical: string;
    try {
      const sheet = openSheet(source.raw);
      physical = sheetPhysicalId(sheet);
    } catch {
      // 区域内原件必须可读；不可读的来源不应进入交接件。
      throw new RangeError(`区域来件 ${source.serial} 不是可核验的贴纸层原件`);
    }
    return {serial: source.serial, layer: source.claimedLayer, edition: source.claimedEdition,
      digest, physical, encoding, bytes: source.raw.length};
  });

  const view = resolveInspections(
    {edition: input.board.edition},
    {edition: input.plan.edition, approved: true, placements: input.plan.placements, rejected: []},
    {accepted: input.actions, confirmed: input.outcome.confirmed},
    input.notes,
  );
  const goodPieces = view.rows
    .filter(row => row.status === 'cleared' && row.inspection)
    .map(row => {
      const note = input.notes.find(n => n.id === row.inspection);
      const check = input.actions.find(a => a.index === note?.checkedIndex);
      return {layer: row.layer, piece: row.piece, inspection: row.inspection!,
        inspector: note?.inspector ?? '', checkedIndex: check?.index ?? note?.checkedIndex ?? 0};
    });

  const wanted = new Set(input.conflictSerials ?? []);
  const conflicts = input.ledger ? input.ledger.traces.filter(trace =>
    wanted.has(trace.serial) || scopeSerials.includes(trace.serial)) : [];
  const damagedRanges = input.ledger
    ? input.ledger.damagedRanges.filter(range =>
        scopeSerials.includes(range.serial) || conflicts.some(t => t.serial === range.serial))
    : [];

  const document: ZoneDocument = {
    format: 'KZH1', zone, edition: input.board.edition, board: input.board,
    scope: {layers: scopeLayers as Layer[], serials: scopeSerials},
    participant: input.participant, currentReceipt: input.currentReceipt ?? null,
    outcomeFingerprint: input.outcome.fingerprint,
    actions: input.actions, notes: input.notes, placements, objects, goodPieces,
    conflicts, damagedRanges, legacySets: input.legacySets ?? [],
  };
  const doc = Buffer.from(JSON.stringify(document), 'utf-8');
  if (doc.length > MAX_DOC) {
    throw new RangeError('区域交接说明超出归档范围');
  }
  const head: Buffer[] = [ZONE_MAGIC];
  const docLength = Buffer.alloc(4);
  docLength.writeUInt32LE(doc.length, 0);
  head.push(docLength, doc);
  const count = Buffer.alloc(2);
  count.writeUInt16LE(input.sources.length, 0);
  head.push(count);
  for (const source of input.sources) {
    const label = Buffer.from(source.serial, 'ascii');
    if (label.length > 32) {
      throw new RangeError('区域来件收件号过长');
    }
    const meta = Buffer.alloc(8);
    meta.writeUInt8(label.length, 0);
    meta.writeUInt8(['A', 'B', 'C'].indexOf(source.claimedLayer), 1);
    meta.writeUInt16LE(source.claimedEdition, 2);
    meta.writeUInt32LE(source.raw.length, 4);
    head.push(meta, label, source.raw, sha(source.raw));
  }
  const body = Buffer.concat(head);
  if (body.length + HASH > MAX_ZONE_BYTES) {
    throw new RangeError('区域交接件过大');
  }
  return Buffer.concat([body, sha(body)]);
}

export interface ZoneObjectCheck {
  index: number;
  serial: string;
  layer: Layer;
  piece: number;
  actionIndex: number;
  fingerprintMatched: boolean;
  piecePresent: boolean;
  physical: string;
}

export interface ZoneLegacyCheck {
  set: string;
  id: string;
  storedReusable: boolean;
  recomputedReusable: boolean;
  consistent: boolean;
  reasons: string[];
}

export interface ZoneOpenReport {
  fingerprint: string;
  zone: string;
  document: ZoneDocument;
  verification: {
    integrity: boolean;
    parts: Array<{serial: string; layer: Layer; edition: number; digestOk: boolean}>;
    actionLineage: ZoneObjectCheck[];
    clearance: {allCleared: boolean; rows: ReviewGroup[]; digest: string; discardedNotes: Array<{id: string; reason: string}>};
    legacy: ZoneLegacyCheck[];
    conflicts: Array<{serial: string; conflict: boolean; physicalCount: number; variants: number}>;
    verified: boolean;
  };
}

export function openZoneHandover(raw: Buffer, expectedZone?: string): ZoneOpenReport {
  if (raw.length < 4 + 4 + 2 + HASH || raw.length > MAX_ZONE_BYTES) {
    throw new RangeError('区域交接件长度不符');
  }
  const body = raw.subarray(0, -HASH);
  if (!sha(body).equals(raw.subarray(-HASH))) {
    throw new RangeError('区域交接件摘要不符');
  }
  const reader = new ZoneReader(body);
  if (!reader.take(4).equals(ZONE_MAGIC)) {
    throw new RangeError('区域交接件格式不明');
  }
  const docLength = reader.u32();
  if (docLength > MAX_DOC) {
    throw new RangeError('区域交接说明超限');
  }
  const document = JSON.parse(new TextDecoder('utf-8', {fatal: true}).decode(reader.take(docLength))) as ZoneDocument;
  if (document.format !== 'KZH1' || !document.zone) {
    throw new RangeError('区域交接说明无效');
  }
  if (expectedZone !== undefined) {
    validateZoneName(expectedZone);
    if (expectedZone !== document.zone) {
      throw new RangeError('区域交接件不属于接收负责区域：' + expectedZone);
    }
  }
  const count = reader.u16();
  if (!count || count > MAX_PARTS) {
    throw new RangeError('区域交接来件数量无效');
  }
  interface Part {serial: string; layer: Layer; edition: number; raw: Buffer; digestOk: boolean}
  const parts: Part[] = [];
  const byDigest = new Map<string, Part>();
  const layers = ['A', 'B', 'C'] as const;
  for (let i = 0; i < count; i++) {
    const labelSize = reader.u8();
    const layerIndex = reader.u8();
    const edition = reader.u16();
    const size = reader.u32();
    const serial = reader.take(labelSize).toString('latin1');
    const payload = reader.take(size);
    const signature = reader.take(HASH);
    const digestOk = sha(payload).equals(signature);
    if (!digestOk) {
      throw new RangeError(`区域来件 ${serial} 摘要不符`);
    }
    const part: Part = {serial, layer: layers[layerIndex]!, edition, raw: Buffer.from(payload), digestOk};
    parts.push(part);
    byDigest.set(shaHex(part.raw), part);
  }
  if (reader.position !== body.length) {
    throw new RangeError('区域交接件尾部有未登记资料');
  }
  if (parts.length !== document.objects.length) {
    throw new RangeError('区域交接目录与内嵌原件数量不符');
  }

  // 1) 本次试贴采用的实物：每条区域动作的指纹必须能指到内嵌原件，且部件确实在该层文件中。
  const actionLineage: ZoneObjectCheck[] = document.actions.map(action => {
    const part = byDigest.get(action.fingerprint);
    let piecePresent = false;
    let physical = '';
    if (part) {
      try {
        const sheet = openSheet(part.raw);
        piecePresent = sheet.layer === action.layer && sheet.pieces.some(p => p.id === action.piece);
        physical = sheetPhysicalId(sheet);
      } catch {
        piecePresent = false;
      }
    }
    return {index: action.index, serial: part?.serial ?? '', layer: action.layer, piece: action.piece,
      actionIndex: action.index, fingerprintMatched: Boolean(part), piecePresent, physical};
  });

  // 2) 独立好件：用与正式复检相同的规则在区域切片上复算。
  const planStub: Assembly = {
    edition: document.edition, approved: true,
    placements: document.placements.map(p => ({...p})),
    rejected: [],
  };
  const view = resolveInspections(
    {edition: document.edition}, planStub, {accepted: document.actions, confirmed: true}, document.notes);
  const clearance = {
    allCleared: document.placements.length > 0
      && view.rows.length >= document.placements.length
      && view.rows.every(row => row.status === 'cleared'),
    rows: view.rows, digest: view.digest, discardedNotes: view.discardedNotes,
  };

  // 3) 旧记录适用性：用内嵌实物与冲突台账的身份索引重新裁决，核对签发说明中的结论。
  const index = new FingerprintIndex();
  const selected: NonNullable<Parameters<typeof evaluateLegacyRecords>[0]['selected']> = {};
  for (const part of parts) {
    index.addRaw(part.raw);
    try {
      const sheet = openSheet(part.raw);
      selected[part.layer] = {
        serial: part.serial, claimedLayer: part.layer, claimedEdition: part.edition,
        fingerprint: shaHex(part.raw), sheet, physical: sheetPhysicalId(sheet),
      };
    } catch {
      // 摘要已验，解析失败会在动作谱系检查中体现。
    }
  }
  for (const trace of document.conflicts) {
    for (const variant of trace.variants) {
      for (const digest of variant.digests) {
        index.addMapping(digest, variant.physical);
      }
    }
  }
  const legacy: ZoneLegacyCheck[] = [];
  for (const set of document.legacySets) {
    const recomputed = evaluateLegacyRecords({
      board: document.board, participant: document.participant,
      outcome: {accepted: document.actions}, selected, index, legacyBoard: set.board,
    }, set.notes);
    for (const verdict of set.verdicts) {
      const again = recomputed.find(v => v.id === verdict.id);
      legacy.push({
        set: set.label, id: verdict.id, storedReusable: verdict.reusable,
        recomputedReusable: again?.reusable ?? false,
        consistent: Boolean(again && again.reusable === verdict.reusable
          && again.matchesCurrentRound === verdict.matchesCurrentRound
          && again.physicalMatchesCurrent === verdict.physicalMatchesCurrent),
        reasons: again?.reasons ?? verdict.reasons,
      });
    }
  }

  const conflicts = document.conflicts.map(trace => ({
    serial: trace.serial, conflict: trace.conflict, physicalCount: trace.physicalCount,
    variants: trace.variants.length,
  }));

  const lineageOk = actionLineage.every(check => check.fingerprintMatched && check.piecePresent);
  const legacyOk = legacy.every(check => check.consistent);
  const integrity = parts.every(part => part.digestOk)
    && parts.every((part, i) => document.objects[i]!.digest === shaHex(part.raw));
  const verified = integrity && lineageOk && clearance.allCleared && legacyOk;

  return {
    fingerprint: shaHex(raw), zone: document.zone, document,
    verification: {
      integrity,
      parts: parts.map(part => ({serial: part.serial, layer: part.layer, edition: part.edition, digestOk: part.digestOk})),
      actionLineage, clearance, legacy, conflicts, verified,
    },
  };
}
