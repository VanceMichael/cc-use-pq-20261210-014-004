import { createHash } from 'node:crypto';
import { openSheet, type Sheet } from '../sheet.js';

export const LAYERS = ['A', 'B', 'C'] as const;
export type Layer = typeof LAYERS[number];
export const MAX_DELIVERIES = 96;
export const MAX_SOURCE_BYTES = 768 * 1024;

export interface Envelope {
  serial: string;
  claimedLayer: Layer;
  claimedEdition: number;
  raw: Buffer;
}

interface Arrival {
  serial: string;
  claimedLayer: Layer;
  claimedEdition: number;
  fingerprint: string;
}

interface Admitted extends Arrival {
  sheet: Sheet;
}

type Problem = 'damaged' | 'claim-mismatch' | 'same-serial-conflict' | 'edition-conflict';

export interface IntakeIssue extends Arrival {
  code: Problem;
  description: string;
}

export interface Intake {
  edition: number;
  selected: Partial<Record<Layer, Admitted>>;
  absent: Layer[];
  oldEditions: Arrival[];
  issues: IntakeIssue[];
  repeats: number;
}

function inspectEnvelope(envelope: Envelope): Arrival {
  const {serial, claimedLayer, claimedEdition, raw} = envelope;
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(serial) || !LAYERS.includes(claimedLayer)
      || !Number.isInteger(claimedEdition) || claimedEdition < 1 || claimedEdition > 65535
      || !Buffer.isBuffer(raw)) {
    throw new RangeError('到件凭条不完整');
  }
  return {serial, claimedLayer, claimedEdition, fingerprint: createHash('sha256').update(raw).digest('hex')};
}

const bySerial = (a: Arrival, b: Arrival) => a.serial.localeCompare(b.serial, 'en')
  || a.claimedLayer.localeCompare(b.claimedLayer, 'en') || a.claimedEdition - b.claimedEdition
  || a.fingerprint.localeCompare(b.fingerprint, 'en');

function conflict(issues: IntakeIssue[], list: Arrival[], code: Problem, description: string) {
  for (const row of list) {
    const {serial, claimedLayer, claimedEdition, fingerprint} = row;
    issues.push({serial, claimedLayer, claimedEdition, fingerprint, code, description});
  }
}

function arrivalKey(x: Arrival) {
  return [x.claimedLayer, x.claimedEdition, x.fingerprint].join('/');
}

export function acceptDeliveries(envelopes: readonly Envelope[], edition: number): Intake {
  if (!Number.isInteger(edition) || edition < 1 || edition > 65535) {
    throw new RangeError('展台版号无效');
  }
  if (!envelopes.length || envelopes.length > MAX_DELIVERIES
      || envelopes.reduce((n, row) => n + row.raw.length, 0) > MAX_SOURCE_BYTES) {
    throw new RangeError('到件超过可核验的范围');
  }
  const byName = new Map<string, Map<string, {info: Arrival; raw: Buffer}>>();
  let repeats = 0;
  for (const envelope of envelopes) {
    const info = inspectEnvelope(envelope);
    const group = byName.get(info.serial) ?? new Map();
    const key = arrivalKey(info);
    if (group.has(key)) {
      repeats++;
    } else {
      group.set(key, {info, raw: envelope.raw});
    }
    byName.set(info.serial, group);
  }

  const candidates: Partial<Record<Layer, Admitted[]>> = {};
  const oldEditions: Arrival[] = [];
  const issues: IntakeIssue[] = [];
  for (const group of byName.values()) {
    const options = [...group.values()];
    if (options.length > 1) {
      conflict(issues, options.map(x => x.info), 'same-serial-conflict', '同一收件号指向不同的来件');
      continue;
    }
    const {info, raw} = options[0]!;
    let sheet: Sheet;
    try {
      sheet = openSheet(raw);
    } catch (error) {
      if (!(error instanceof RangeError)) {
        throw error;
      }
      issues.push({...info, code: 'damaged', description: error.message});
      continue;
    }
    if (sheet.layer !== info.claimedLayer || sheet.edition !== info.claimedEdition) {
      issues.push({...info, code: 'claim-mismatch', description: '凭条与层文件内的版号或层次不符'});
    } else if (sheet.edition !== edition) {
      oldEditions.push(info);
    } else {
      (candidates[sheet.layer] ??= []).push({...info, sheet});
    }
  }

  const selected: Intake['selected'] = {};
  for (const layer of LAYERS) {
    const list = candidates[layer];
    if (!list?.length) {
      continue;
    }
    list.sort(bySerial);
    if (new Set(list.map(x => x.fingerprint)).size > 1) {
      conflict(issues, list, 'edition-conflict', '同层同版存在两种不同原件');
      continue;
    }
    selected[layer] = list[0];
    repeats += list.length - 1;
  }
  return {edition, selected, absent: LAYERS.filter(x => !selected[x]),
    oldEditions: oldEditions.sort(bySerial), issues: issues.sort(bySerial), repeats};
}
