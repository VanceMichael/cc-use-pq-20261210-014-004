import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { packSheet, packCompactSheet } from '../src/sheet.js';
import { packLot, describeLot, openAnyLot, packCompactLot } from '../src/archive/delivery-lot.js';
import { issueReceipt, review } from '../src/archive/kit-receipt.js';
import { acceptDeliveries } from '../src/desk/intake.js';
import { assemblyPlan, type Board } from '../src/desk/assembly.js';
import type { Tryout } from '../src/desk/trials.js';
import type { InspectionNote } from '../src/desk/reinspection.js';
import { resolveInspections } from '../src/desk/reinspection.js';
import { buildDeliveryLedger, traceSerial } from '../src/archive/ledger.js';
import { evaluateCarryOver } from '../src/archive/carry-over.js';
import { exportZoneHandover, openZoneHandover } from '../src/archive/zone-copy.js';

// pq-20261210-014-004 复核：
// 同一套含大量重复格线的分层贴纸先以旧 SKT1/SKL1 寄出，首批在途损坏（坏件范围已知、
// 尾件不全）；随后分件以新 SKT2/SKL2 补到，其中 B 层实物被替换。脚本逐项核对
// 体积上限、跨编码同一实物只确认一次、同收件号冲突追溯、旧复检能否沿用，
// 以及只收到 B 区域资料的接班人能否独立验证试贴实物、独立好件与冲突范围。

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

function grid(edition: number, layer: 'A' | 'B' | 'C', cols: number, rows: number,
  o: {idStart: number; cw: number; ch: number; sx: number; sy: number; ox?: number; oy?: number;
    under?: (c: number, r: number) => number}) {
  const pieces = [];
  let id = o.idStart;
  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      pieces.push({id: id++, x: c * o.sx + (o.ox ?? 0), y: r * o.sy + (o.oy ?? 0),
        width: o.cw, height: o.ch, under: o.under ? o.under(c, r) : 0});
    }
  }
  return {edition, layer, pieces};
}

const board: Board = {
  edition: 14, width: 240, height: 160,
  required: {
    A: Array.from({length: 120}, (_, i) => i + 1),
    B: Array.from({length: 120}, (_, i) => 1001 + i),
    C: Array.from({length: 48}, (_, i) => 2001 + i),
  },
};

const A0 = grid(14, 'A', 12, 10, {idStart: 1, cw: 16, ch: 12, sx: 18, sy: 14});
const B0 = grid(14, 'B', 12, 10, {idStart: 1001, cw: 14, ch: 10, sx: 18, sy: 14, ox: 1, oy: 1,
  under: (c, r) => r * 12 + c + 1});
const B1 = grid(14, 'B', 12, 10, {idStart: 1001, cw: 12, ch: 8, sx: 18, sy: 14, ox: 2, oy: 2,
  under: (c, r) => r * 12 + c + 1});
const C0 = grid(14, 'C', 12, 4, {idStart: 2001, cw: 10, ch: 8, sx: 18, sy: 14, ox: 2, oy: 2,
  under: (c, r) => 1001 + r * 12 + c});

const oldRaw = {A: packSheet(A0), B: packSheet(B0), C: packSheet(C0)};
const newRaw = {A: packCompactSheet(A0), B: packCompactSheet(B1), C: packCompactSheet(C0)};
const oldEnvelopes = [
  {serial: 'grid-a', claimedLayer: 'A' as const, claimedEdition: 14, raw: oldRaw.A},
  {serial: 'grid-b', claimedLayer: 'B' as const, claimedEdition: 14, raw: oldRaw.B},
  {serial: 'grid-c', claimedLayer: 'C' as const, claimedEdition: 14, raw: oldRaw.C},
];
const newEnvelopes = [
  {serial: 'grid-a', claimedLayer: 'A' as const, claimedEdition: 14, raw: newRaw.A, ref: sha(oldRaw.A)},
  {serial: 'grid-b', claimedLayer: 'B' as const, claimedEdition: 14, raw: newRaw.B},
  {serial: 'grid-c', claimedLayer: 'C' as const, claimedEdition: 14, raw: newRaw.C, ref: sha(oldRaw.C)},
];

function logFor(envelopes: typeof oldEnvelopes): Tryout[] {
  const plan = assemblyPlan(acceptDeliveries(envelopes, board.edition), board);
  assert.equal(plan.approved, true, JSON.stringify(plan.rejected));
  const log: Tryout[] = [];
  for (const place of plan.placements) {
    const common = {participant: 'tester', layer: place.layer, piece: place.id, fingerprint: place.origin};
    log.push({...common, kind: 'place', index: log.length + 1});
    log.push({...common, kind: 'review', index: log.length + 1});
  }
  return log;
}
const notesFor = (log: Tryout[]): InspectionNote[] => log
  .filter(a => a.kind === 'review')
  .map(a => ({id: 'check-' + a.index, piece: a.piece, layer: a.layer, lotFingerprint: a.fingerprint,
    inspector: 'staff', observation: 'accept' as const, comment: '', checkedIndex: a.index}));

const oldActions = logFor(oldEnvelopes);
const newActions = logFor(newEnvelopes);
const oldNotes = notesFor(oldActions);
const newNotes = notesFor(newActions);
const oldReview = review(board, oldEnvelopes, 'tester', oldActions);
const newReview = review(board, newEnvelopes, 'tester', newActions);
assert.equal(resolveInspections(oldReview.intake, oldReview.plan, oldReview.outcome, oldNotes).canDisplay, true);
assert.equal(resolveInspections(newReview.intake, newReview.plan, newReview.outcome, newNotes).canDisplay, true);
const oldReceipt = issueReceipt(board, oldEnvelopes, 'tester', oldActions);
const newReceipt = issueReceipt(board, newEnvelopes, 'tester', newActions);

// 旧交接件（SKL1 + SKT1）与完整新交接件（SKL2 + SKT2）。
const oldBox = packLot(oldEnvelopes);
const newBox = packCompactLot(newEnvelopes);
assert.ok(newBox.length * 3 <= oldBox.length * 2, '新交接件超过旧件三分之二');

// 首批到件：B 载荷损坏、C 被截断。
const preview = describeLot(oldBox);
const damaged = Buffer.from(oldBox);
damaged[preview.records[1]!.offset + 2] ^= 0x10;
const firstBatch = damaged.subarray(0, oldBox.length - 40);
const batch = openAnyLot(firstBatch);
assert.deepEqual(batch.entries.map(e => [e.serial, e.state]), [
  ['grid-a', 'complete'], ['grid-b', 'bad-payload'], ['grid-c', 'incomplete'],
]);
assert.deepEqual(batch.available.map(e => e.serial), ['grid-a']);

// 跨批次台账：旧箱、坏首批、新补箱、两轮凭据、单件补到。
const ledger = buildDeliveryLedger([
  {label: 'old-box', kind: 'lot', raw: oldBox},
  {label: 'first-batch-damaged', kind: 'lot', raw: firstBatch},
  {label: 'new-supplement', kind: 'lot', raw: newBox},
  {label: 'old-trial-receipt', kind: 'receipt', raw: oldReceipt},
  {label: 'current-trial-receipt', kind: 'receipt', raw: newReceipt},
  {label: 'c-single-piece', kind: 'sheet', raw: newRaw.C, serial: 'grid-c', claimedLayer: 'C', claimedEdition: 14},
]);
assert.equal(ledger.confirmations.length, 4);
const bTrace = traceSerial(ledger, 'grid-b')!;
assert.equal(bTrace.conflict, true);
assert.equal(bTrace.variants.length, 2);

// 旧 B 复检针对被替换的实物，不能沿用；未替换的 A/C 同实物跨编码仍可作依据。
const oldBNotes = oldNotes.filter(n => n.layer === 'B');
const oldANotes = oldNotes.filter(n => n.layer === 'A');
const carryB = evaluateCarryOver(newReceipt, [{label: 'old-b-round', notes: oldBNotes, receipt: oldReceipt}]);
const carryA = evaluateCarryOver(newReceipt, [{label: 'old-a-round', notes: oldANotes, receipt: oldReceipt}]);
assert.equal(carryB.blocked.length, 120);
assert.ok(carryB.sets[0]!.verdicts.some(v => v.reasons.some(r => r.includes('来件已替换'))));
assert.equal(carryA.reusableNotes.length, 120);

// 接班人只收 B 区域交接件，独立复算。
const zone = exportZoneHandover({
  zone: 'b-zone', board, participant: 'tester', outcome: newReview.outcome, plan: newReview.plan,
  sources: [newEnvelopes[1]!], actions: newActions.filter(a => a.layer === 'B'),
  notes: newNotes.filter(n => n.layer === 'B'), ledger, conflictSerials: ['grid-b'],
  legacySets: [{label: 'old-b-round', board, notes: oldBNotes, verdicts: carryB.sets[0]!.verdicts}],
  currentReceipt: sha(newReceipt),
});
const openedZone = openZoneHandover(zone, 'b-zone');
assert.equal(openedZone.verification.verified, true);

const summary = {
  scenario: 'pq-20261210-014-004',
  bytes: {oldHandover: oldBox.length, newHandover: newBox.length,
    ratio: Number((newBox.length / oldBox.length).toFixed(3)), limit: 2 / 3, passed: newBox.length * 3 <= oldBox.length * 2},
  firstBatch: batch.entries.map(e => ({serial: e.serial, state: e.state, received: e.received, bytes: e.bytes})),
  physicalConfirmations: ledger.confirmations.map(c => ({physical: c.physical.slice(0, 12), serials: c.serials,
    encodings: c.encodings, occurrences: c.occurrences})),
  serialGridB: {conflict: bTrace.conflict, variants: bTrace.variants.map(v => ({
    physical: v.physical.slice(0, 12), encodings: v.encodings, sources: v.sources.length,
    trialRounds: v.trialRounds.length}))},
  legacyReuse: {
    replacedB: {blocked: carryB.blocked.length, sampleReason: carryB.sets[0]!.verdicts[0]!.reasons[0]},
    unchangedA: {reusable: carryA.reusableNotes.length},
  },
  successorZone: {zone: openedZone.zone, bytes: zone.length, verified: openedZone.verification.verified,
    trialObjects: openedZone.document.objects.length,
    independentCleared: openedZone.verification.clearance.rows.filter(r => r.status === 'cleared').length,
    conflictScope: openedZone.verification.conflicts,
    legacyChecksConsistent: openedZone.verification.legacy.every(l => l.consistent)},
};
console.log(JSON.stringify(summary, null, 2));
console.log('PQ-014 ACCEPTANCE OK');
