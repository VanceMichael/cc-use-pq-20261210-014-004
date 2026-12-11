import { createHash } from 'node:crypto';
import { openAnyLot } from './delivery-lot.js';
import { reopenReceipt } from './kit-receipt.js';
import { FingerprintIndex } from '../desk/record-validity.js';
import { openSheet, pieceGeometryHash, physicalIdOfRaw, sniffSheetEncoding } from '../sheet.js';
import type { Envelope, Layer } from '../desk/intake.js';
import type { Tryout } from '../desk/trials.js';

export type SourceState = 'complete' | 'bad-payload' | 'incomplete';
export type SourceEncoding = 'SKT1' | 'SKT2' | 'RAW';
export type PackageKind = 'old-lot' | 'new-lot' | 'sheet' | 'receipt' | 'envelopes';

export interface DeliverySource {
  packageLabel: string;
  packageKind: PackageKind;
  packageDigest: string | null;
  serial: string;
  claimedLayer: Layer;
  claimedEdition: number;
  encoding: SourceEncoding;
  /** 目录/凭条登记的原件摘要（坏件时仍是预期原件的身份）。 */
  digest: string;
  /** 实际读到的字节摘要；完整时与 digest 相同。 */
  actualDigest: string | null;
  /** 与编码无关的实物身份；坏件无法解析时可能为 null，由完整来源对照补齐。 */
  physical: string | null;
  /** 新旧交接件之间的显式对照摘要。 */
  ref: string | null;
  state: SourceState;
  offset: number | null;
  received: number | null;
  bytes: number;
  batch: string | null;
  message?: string | undefined;
  pieceIds?: number[];
  geometryHash?: string;
}

export interface DamageRange {
  packageLabel: string;
  serial: string;
  kind: 'bad-payload' | 'incomplete';
  offset: number | null;
  bytes: number;
  received: number | null;
  fingerprint: string;
  message?: string | undefined;
}

export interface TrialUse {
  layer: Layer;
  piece: number;
  digest: string;
  physical: string;
  reviewIndex: number | null;
}

export interface TrialRound {
  receipt: string;
  participant: string;
  edition: number;
  confirmed: boolean;
  outcomeFingerprint: string;
  uses: TrialUse[];
}

export interface SerialVariant {
  serial: string;
  layer: Layer;
  edition: number;
  claims: Array<{layer: Layer; edition: number}>;
  physical: string;
  digests: string[];
  encodings: SourceEncoding[];
  pieceIds: number[];
  geometryHash: string | null;
  complete: boolean;
  sources: DeliverySource[];
  trialRounds: TrialRound[];
}

export interface SerialTrace {
  serial: string;
  conflict: boolean;
  physicalCount: number;
  variants: SerialVariant[];
  damagedRanges: DamageRange[];
}

export interface PhysicalConfirmation {
  physical: string;
  layer: Layer;
  edition: number;
  serials: string[];
  encodings: SourceEncoding[];
  occurrences: number;
  packages: string[];
}

export interface Ledger {
  labels: string[];
  sources: DeliverySource[];
  traces: SerialTrace[];
  confirmations: PhysicalConfirmation[];
  damagedRanges: DamageRange[];
  trialRounds: TrialRound[];
}

export type LedgerPackageInput =
  | {label: string; kind: 'lot'; raw: Buffer}
  | {label: string; kind: 'sheet'; raw: Buffer; serial: string; claimedLayer?: Layer; claimedEdition?: number}
  | {label: string; kind: 'receipt'; raw: Buffer}
  | {label: string; kind: 'envelopes'; envelopes: Envelope[]};

function shaHex(data: Buffer) {
  return createHash('sha256').update(data).digest('hex');
}

function sheetSummary(raw: Buffer) {
  try {
    const sheet = openSheet(raw);
    return {pieceIds: sheet.pieces.map(p => p.id).sort((a, b) => a - b), geometryHash: pieceGeometryHash(sheet)};
  } catch {
    return undefined;
  }
}

function safePhysical(raw: Buffer, digest: string) {
  try {
    return physicalIdOfRaw(raw);
  } catch {
    return 'raw:' + digest;
  }
}

interface Collected {
  sources: DeliverySource[];
  rounds: TrialRound[];
  labels: string[];
  digestPhysical: Map<string, string>;
}

function registerComplete(col: Collected, source: DeliverySource, raw: Buffer) {
  if (source.state === 'complete') {
    col.digestPhysical.set(source.digest, source.physical ?? safePhysical(raw, source.digest));
  }
}

function sourceFromEnvelope(label: string, packageKind: PackageKind, env: Envelope, packageDigest: string | null): DeliverySource {
  const digest = shaHex(env.raw);
  const summary = sheetSummary(env.raw);
  let state: SourceState = 'complete';
  let message: string | undefined;
  try {
    openSheet(env.raw);
  } catch (error) {
    state = 'bad-payload';
    message = error instanceof Error ? error.message : String(error);
  }
  return {
    packageLabel: label, packageKind, packageDigest, serial: env.serial,
    claimedLayer: env.claimedLayer, claimedEdition: env.claimedEdition,
    encoding: sniffSheetEncoding(env.raw) ?? 'RAW',
    digest, actualDigest: digest, physical: state === 'complete' ? safePhysical(env.raw, digest) : null,
    ref: env.ref ?? null, state, offset: null, received: env.raw.length, bytes: env.raw.length,
    batch: env.batch ?? null, message, ...(summary ?? {}),
  };
}

function collectPackage(input: LedgerPackageInput, col: Collected) {
  col.labels.push(input.label);
  if (input.kind === 'envelopes') {
    for (const env of input.envelopes) {
      const source = sourceFromEnvelope(input.label, 'envelopes', env, null);
      col.sources.push(source);
      registerComplete(col, source, env.raw);
    }
    return;
  }
  if (input.kind === 'sheet') {
    const source = sourceFromEnvelope(input.label, 'sheet', {
      serial: input.serial,
      claimedLayer: input.claimedLayer ?? (() => {
        const sheet = openSheet(input.raw);
        return sheet.layer;
      })(),
      claimedEdition: input.claimedEdition ?? openSheet(input.raw).edition,
      raw: input.raw,
    }, shaHex(input.raw));
    col.sources.push(source);
    registerComplete(col, source, input.raw);
    return;
  }
  if (input.kind === 'receipt') {
    const opened = reopenReceipt(input.raw);
    const packageDigest = opened.receipt;
    for (const env of opened.sources) {
      const source = sourceFromEnvelope(input.label || `receipt:${opened.receipt.slice(0, 12)}`, 'receipt', env, packageDigest);
      col.sources.push(source);
      registerComplete(col, source, env.raw);
    }
    const uses: TrialUse[] = opened.outcome.accepted
      .filter((action: Tryout) => action.kind === 'review')
      .map((action: Tryout) => ({
        layer: action.layer, piece: action.piece, digest: action.fingerprint,
        physical: col.digestPhysical.get(action.fingerprint) ?? action.fingerprint,
        reviewIndex: action.index,
      }));
    col.rounds.push({
      receipt: opened.receipt, participant: opened.participant,
      edition: opened.plan.edition, confirmed: opened.outcome.confirmed,
      outcomeFingerprint: opened.outcome.fingerprint, uses,
    });
    return;
  }
  // lot：自动识别 SKL1 / SKL2，逐条归一化完整/坏件/截断状态。
  const opened = openAnyLot(input.raw);
  const packageDigest = shaHex(input.raw);
  const format = opened.format;
  for (const entry of opened.entries) {
    const payload = input.raw.subarray(entry.offset, entry.offset + entry.bytes);
    const actualDigest = 'actualDigest' in entry && entry.actualDigest
      ? entry.actualDigest
      : (payload.length === entry.bytes ? shaHex(payload) : null);
    const recordedPhysical = 'physical' in entry ? entry.physical : null;
    const ref = 'ref' in entry ? entry.ref : null;
    const batch = 'batch' in entry ? entry.batch : null;
    const encoding: SourceEncoding = 'encoding' in entry
      ? entry.encoding
      : (sniffSheetEncoding(payload) ?? 'RAW');
    const summary = entry.state === 'complete' ? sheetSummary(payload) : undefined;
    const source: DeliverySource = {
      packageLabel: input.label,
      packageKind: format === 'SKL2' ? 'new-lot' : 'old-lot',
      packageDigest,
      serial: entry.serial, claimedLayer: entry.claimedLayer, claimedEdition: entry.claimedEdition,
      encoding,
      digest: entry.fingerprint, actualDigest,
      physical: recordedPhysical ?? (entry.state === 'complete' ? safePhysical(payload, entry.fingerprint) : null),
      ref, state: entry.state, offset: entry.offset, received: entry.received, bytes: entry.bytes,
      batch, ...(summary ?? {}),
    };
    col.sources.push(source);
    if (entry.state === 'complete') {
      col.digestPhysical.set(entry.fingerprint, source.physical ?? safePhysical(payload, entry.fingerprint));
    }
  }
}

/**
 * 汇总多个新旧整箱、散件与凭据，建立收件号 → 内容变体 → 来源/试贴轮次的对照台账。
 * 同一 physical 即使以 SKT1/SKT2 两种编码出现，也只形成一次实物交付确认。
 */
export function buildDeliveryLedger(packages: readonly LedgerPackageInput[]): Ledger {
  if (!packages.length) {
    throw new RangeError('交接台账至少需要一个来件包');
  }
  const col: Collected = {sources: [], rounds: [], labels: [], digestPhysical: new Map()};
  for (const input of packages) {
    collectPackage(input, col);
  }

  // 坏件/截断件用目录登记的预期摘要，借完整来源补齐实物身份。
  for (const source of col.sources) {
    if (!source.physical) {
      source.physical = col.digestPhysical.get(source.digest) ?? null;
    }
  }

  const damagedRanges: DamageRange[] = col.sources
    .filter((source): source is DeliverySource & {state: 'bad-payload' | 'incomplete'} => source.state !== 'complete')
    .map(source => ({
      packageLabel: source.packageLabel, serial: source.serial, kind: source.state,
      offset: source.offset, bytes: source.bytes, received: source.received,
      fingerprint: source.digest, ...(source.message ? {message: source.message} : {}),
    }));

  const bySerial = new Map<string, DeliverySource[]>();
  for (const source of col.sources) {
    const list = bySerial.get(source.serial) ?? [];
    list.push(source);
    bySerial.set(source.serial, list);
  }

  const traces: SerialTrace[] = [];
  for (const [serial, sources] of [...bySerial].sort((a, b) => a[0].localeCompare(b[0], 'en'))) {
    const groups = new Map<string, SerialVariant>();
    for (const source of sources) {
      const key = source.physical ?? 'digest:' + source.digest;
      let variant = groups.get(key);
      if (!variant) {
        variant = {
          serial, layer: source.claimedLayer, edition: source.claimedEdition,
          claims: [], physical: key.startsWith('digest:') ? source.digest : key,
          digests: [], encodings: [], pieceIds: [], geometryHash: null,
          complete: false, sources: [], trialRounds: [],
        };
        groups.set(key, variant);
      }
      variant.sources.push(source);
      if (!variant.claims.some(c => c.layer === source.claimedLayer && c.edition === source.claimedEdition)) {
        variant.claims.push({layer: source.claimedLayer, edition: source.claimedEdition});
      }
      if (!variant.digests.includes(source.digest)) {
        variant.digests.push(source.digest);
      }
      if (!variant.encodings.includes(source.encoding)) {
        variant.encodings.push(source.encoding);
      }
      if (source.state === 'complete') {
        variant.complete = true;
        if (source.pieceIds?.length && variant.pieceIds.length === 0) {
          variant.pieceIds = source.pieceIds;
          variant.geometryHash = source.geometryHash ?? null;
          variant.layer = source.claimedLayer;
          variant.edition = source.claimedEdition;
        }
      }
    }
    const variants = [...groups.values()].sort((a, b) => a.physical.localeCompare(b.physical, 'hex'));
    for (const variant of variants) {
      for (const round of col.rounds) {
        const used = round.uses.some(use =>
          use.physical === variant.physical || variant.digests.includes(use.digest)
          || variant.sources.some(s => s.digest === use.digest));
        if (used && !variant.trialRounds.some(r => r.receipt === round.receipt)) {
          variant.trialRounds.push(round);
        }
      }
    }
    traces.push({
      serial, conflict: variants.length > 1, physicalCount: variants.length,
      variants,
      damagedRanges: damagedRanges.filter(range => range.serial === serial),
    });
  }

  const byPhysical = new Map<string, DeliverySource[]>();
  for (const source of col.sources) {
    if (source.state !== 'complete' || !source.physical || source.physical.startsWith('raw:')) {
      continue;
    }
    const list = byPhysical.get(source.physical) ?? [];
    list.push(source);
    byPhysical.set(source.physical, list);
  }
  const confirmations: PhysicalConfirmation[] = [...byPhysical.entries()]
    .map(([physical, sources]) => ({
      physical,
      layer: sources[0]!.claimedLayer,
      edition: sources[0]!.claimedEdition,
      serials: [...new Set(sources.map(s => s.serial))].sort((a, b) => a.localeCompare(b, 'en')),
      encodings: [...new Set(sources.map(s => s.encoding))],
      occurrences: sources.length,
      packages: [...new Set(sources.map(s => s.packageLabel))].sort((a, b) => a.localeCompare(b, 'en')),
    }))
    .sort((a, b) => a.physical.localeCompare(b.physical, 'hex'));

  return {labels: col.labels, sources: col.sources, traces, confirmations, damagedRanges, trialRounds: col.rounds};
}

export function traceSerial(ledger: Ledger, serial: string): SerialTrace | undefined {
  return ledger.traces.find(trace => trace.serial === serial);
}

/** 负责人速查：某收件号下每件内容的来源、完成过的试贴轮次与冲突结论。 */
export function serialTraceReport(ledger: Ledger, serial: string) {
  const trace = traceSerial(ledger, serial);
  if (!trace) {
    return {serial, found: false as const};
  }
  return {
    serial, found: true as const, conflict: trace.conflict, physicalCount: trace.physicalCount,
    damagedRanges: trace.damagedRanges,
    variants: trace.variants.map(variant => ({
      physical: variant.physical,
      layer: variant.layer, edition: variant.edition, claims: variant.claims,
      encodings: variant.encodings, digests: variant.digests,
      pieceIds: variant.pieceIds, geometryHash: variant.geometryHash, complete: variant.complete,
      sources: variant.sources.map(source => ({
        package: source.packageLabel, kind: source.packageKind, serial: source.serial,
        encoding: source.encoding, state: source.state, digest: source.digest,
        physical: source.physical, ref: source.ref, offset: source.offset,
        bytes: source.bytes, received: source.received, batch: source.batch, message: source.message,
      })),
      trialRounds: variant.trialRounds.map(round => ({
        receipt: round.receipt, participant: round.participant, edition: round.edition,
        confirmed: round.confirmed, outcomeFingerprint: round.outcomeFingerprint,
        reviewActions: round.uses.filter(use => variant.digests.includes(use.digest)
          || use.physical === variant.physical).map(use => ({
          layer: use.layer, piece: use.piece, checkedIndex: use.reviewIndex, digest: use.digest,
        })),
      })),
    })),
  };
}

/** 供复检/交接模块复用：把台账中所有摘要与实物身份的对照收集成索引。 */
export function indexFromLedger(ledger: Ledger): FingerprintIndex {
  const index = new FingerprintIndex();
  for (const source of ledger.sources) {
    if (source.physical) {
      index.addMapping(source.digest, source.physical);
      if (source.actualDigest) {
        index.addMapping(source.actualDigest, source.physical);
      }
      if (source.ref) {
        index.addMapping(source.ref, source.physical);
      }
    }
  }
  return index;
}
