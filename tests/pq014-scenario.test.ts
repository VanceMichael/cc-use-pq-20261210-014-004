import assert from 'node:assert/strict';
import test, { before } from 'node:test';
import { mkdtemp, mkdir, rm, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { tmpdir } from 'node:os';
import { createHash } from 'node:crypto';
import { packSheet, packCompactSheet, openSheet, physicalIdOfRaw, type Sheet } from '../src/sheet.js';
import { packLot, describeLot, openAnyLot, packCompactLot } from '../src/archive/delivery-lot.js';
import { issueReceipt, review } from '../src/archive/kit-receipt.js';
import { acceptDeliveries, type Envelope } from '../src/desk/intake.js';
import { assemblyPlan, type Board } from '../src/desk/assembly.js';
import type { Tryout } from '../src/desk/trials.js';
import type { InspectionNote } from '../src/desk/reinspection.js';
import { resolveInspections } from '../src/desk/reinspection.js';
import { buildDeliveryLedger, traceSerial, serialTraceReport } from '../src/archive/ledger.js';
import { evaluateCarryOver } from '../src/archive/carry-over.js';
import { exportZoneHandover, openZoneHandover } from '../src/archive/zone-copy.js';
import { dispatch } from '../src/main.js';

const sha = (b: Buffer) => createHash('sha256').update(b).digest('hex');

interface GridOptions {
  idStart: number; cw: number; ch: number; sx: number; sy: number;
  ox?: number; oy?: number; under?: (c: number, r: number) => number;
}

function grid(edition: number, layer: 'A' | 'B' | 'C', cols: number, rows: number, o: GridOptions): Sheet {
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

const BOARD: Board = {
  edition: 14, width: 240, height: 160,
  required: {
    A: Array.from({length: 120}, (_, i) => i + 1),
    B: Array.from({length: 120}, (_, i) => 1001 + i),
    C: Array.from({length: 48}, (_, i) => 2001 + i),
  },
};

function buildKit() {
  const A0 = grid(14, 'A', 12, 10, {idStart: 1, cw: 16, ch: 12, sx: 18, sy: 14});
  const B0 = grid(14, 'B', 12, 10, {idStart: 1001, cw: 14, ch: 10, sx: 18, sy: 14, ox: 1, oy: 1,
    under: (c, r) => r * 12 + c + 1});
  // 同一收件号下被替换的一层：部件号与支撑不变，几何内容不同。
  const B1 = grid(14, 'B', 12, 10, {idStart: 1001, cw: 12, ch: 8, sx: 18, sy: 14, ox: 2, oy: 2,
    under: (c, r) => r * 12 + c + 1});
  const C0 = grid(14, 'C', 12, 4, {idStart: 2001, cw: 10, ch: 8, sx: 18, sy: 14, ox: 2, oy: 2,
    under: (c, r) => 1001 + r * 12 + c});

  const oldRaw = {A: packSheet(A0), B: packSheet(B0), C: packSheet(C0)};
  const newRaw = {A: packCompactSheet(A0), B: packCompactSheet(B1), C: packCompactSheet(C0)};

  const oldEnvelopes: Envelope[] = [
    {serial: 'grid-a', claimedLayer: 'A', claimedEdition: 14, raw: oldRaw.A},
    {serial: 'grid-b', claimedLayer: 'B', claimedEdition: 14, raw: oldRaw.B},
    {serial: 'grid-c', claimedLayer: 'C', claimedEdition: 14, raw: oldRaw.C},
  ];
  const newEnvelopes: Envelope[] = [
    {serial: 'grid-a', claimedLayer: 'A', claimedEdition: 14, raw: newRaw.A, ref: sha(oldRaw.A)},
    {serial: 'grid-b', claimedLayer: 'B', claimedEdition: 14, raw: newRaw.B},
    {serial: 'grid-c', claimedLayer: 'C', claimedEdition: 14, raw: newRaw.C, ref: sha(oldRaw.C)},
  ];

  const makeLog = (envelopes: Envelope[], participant = 'tester'): Tryout[] => {
    const plan = assemblyPlan(acceptDeliveries(envelopes, BOARD.edition), BOARD);
    assert.equal(plan.approved, true, JSON.stringify(plan.rejected));
    const log: Tryout[] = [];
    for (const place of plan.placements) {
      const common = {participant, layer: place.layer, piece: place.id, fingerprint: place.origin};
      log.push({...common, kind: 'place', index: log.length + 1});
      log.push({...common, kind: 'review', index: log.length + 1});
    }
    return log;
  };
  const notesFor = (log: Tryout[]): InspectionNote[] => log
    .filter(action => action.kind === 'review')
    .map(action => ({id: 'check-' + action.index, piece: action.piece, layer: action.layer,
      lotFingerprint: action.fingerprint, inspector: 'staff', observation: 'accept',
      comment: '', checkedIndex: action.index}));

  const oldActions = makeLog(oldEnvelopes);
  const newActions = makeLog(newEnvelopes);
  const oldNotes = notesFor(oldActions);
  const newNotes = notesFor(newActions);
  const oldReview = review(BOARD, oldEnvelopes, 'tester', oldActions);
  const newReview = review(BOARD, newEnvelopes, 'tester', newActions);
  assert.equal(oldReview.outcome.confirmed, true);
  assert.equal(newReview.outcome.confirmed, true);
  assert.equal(resolveInspections(oldReview.intake, oldReview.plan, oldReview.outcome, oldNotes).canDisplay, true);
  assert.equal(resolveInspections(newReview.intake, newReview.plan, newReview.outcome, newNotes).canDisplay, true);

  const oldReceipt = issueReceipt(BOARD, oldEnvelopes, 'tester', oldActions);
  const newReceipt = issueReceipt(BOARD, newEnvelopes, 'tester', newActions);

  const oldBox = packLot(oldEnvelopes);
  const newBox = packCompactLot(newEnvelopes);
  // 同样的新编码原件放进旧 SKL1 整箱，也应满足体积约束。
  const newInOldContainer = packLot(newEnvelopes);

  const preview = describeLot(oldBox);
  const damagedBuffer = Buffer.from(oldBox);
  damagedBuffer[preview.records[1]!.offset + 2] ^= 0x10; // grid-b 载荷损坏
  const firstBatch = damagedBuffer.subarray(0, oldBox.length - 40); // grid-c 尾部不全

  const ledger = buildDeliveryLedger([
    {label: 'old-box', kind: 'lot', raw: oldBox},
    {label: 'first-batch-damaged', kind: 'lot', raw: firstBatch},
    {label: 'new-supplement', kind: 'lot', raw: newBox},
    {label: 'old-trial-receipt', kind: 'receipt', raw: oldReceipt},
    {label: 'current-trial-receipt', kind: 'receipt', raw: newReceipt},
    {label: 'c-single-piece', kind: 'sheet', raw: newRaw.C, serial: 'grid-c', claimedLayer: 'C', claimedEdition: 14},
  ]);

  const oldBNotes = oldNotes.filter(note => note.layer === 'B');
  const oldANotes = oldNotes.filter(note => note.layer === 'A');
  const oldCNotes = oldNotes.filter(note => note.layer === 'C');
  const carryB = evaluateCarryOver(newReceipt, [{label: 'old-b-round', notes: oldBNotes, receipt: oldReceipt}]);
  const carryA = evaluateCarryOver(newReceipt, [{label: 'old-a-round', notes: oldANotes, receipt: oldReceipt}]);
  const carryC = evaluateCarryOver(newReceipt, [{label: 'old-c-round', notes: oldCNotes, receipt: oldReceipt}]);

  const bVerdicts = carryB.sets[0]!.verdicts;
  const zone = exportZoneHandover({
    zone: 'b-zone', board: BOARD, participant: 'tester', outcome: newReview.outcome,
    plan: newReview.plan, sources: [newEnvelopes[1]!],
    actions: newActions.filter(action => action.layer === 'B'),
    notes: newNotes.filter(note => note.layer === 'B'),
    ledger, conflictSerials: ['grid-b'],
    legacySets: [{label: 'old-b-round', board: BOARD, notes: oldBNotes, verdicts: bVerdicts}],
    currentReceipt: sha(newReceipt),
  });

  return {
    sheets: {A0, B0, B1, C0}, oldRaw, newRaw, oldEnvelopes, newEnvelopes,
    oldActions, newActions, oldNotes, newNotes, oldBNotes, oldANotes, oldCNotes,
    oldReceipt, newReceipt, oldBox, newBox, newInOldContainer, firstBatch,
    ledger, carryB, carryA, carryC, bVerdicts, zone,
  };
}

type Scenario = ReturnType<typeof buildKit>;
let sc: Scenario;
before(() => { sc = buildKit(); });

test('SKT2 紧凑层可往返、可识别摘要损坏，且与 SKT1 共享同一实物身份', () => {
  const A0 = sc.sheets.A0;
  const {oldRaw, newRaw} = sc;
  const delta = packCompactSheet(A0, {codec: 'delta'});
  assert.ok(delta.subarray(0, 4).equals(Buffer.from('SKT2')));
  assert.deepEqual(openSheet(newRaw.A), A0);
  assert.deepEqual(openSheet(delta), A0);
  assert.notEqual(oldRaw.A.length, newRaw.A.length);
  assert.ok(newRaw.A.length < oldRaw.A.length * 2 / 3);
  assert.equal(physicalIdOfRaw(oldRaw.A), physicalIdOfRaw(newRaw.A));
  const tampered = Buffer.from(newRaw.A);
  tampered[20] ^= 0x01;
  assert.throws(() => openSheet(tampered), /摘要不符/);
  assert.throws(() => openSheet(newRaw.A.subarray(0, -5)), /紧凑贴纸层文件头|摘要/);
});

test('完整新交接件总字节不超过相同来件旧交接件的三分之二', () => {
  const ratio = sc.newBox.length / sc.oldBox.length;
  assert.ok(sc.newBox.length * 3 <= sc.oldBox.length * 2,
    `SKL2 新箱 ${sc.newBox.length} > 旧箱 ${sc.oldBox.length} 的 2/3（ratio=${ratio.toFixed(3)}）`);
  assert.ok(sc.newInOldContainer.length * 3 <= sc.oldBox.length * 2,
    'SKL1 容器装载 SKT2 来件也应满足三分之二约束');
  // 网格越重复，差值编码本身也应明显小于旧定长记录。
  const deltaA = packCompactSheet(sc.sheets.A0, {codec: 'delta'});
  assert.ok(deltaA.length <= sc.oldRaw.A.length * 2 / 3);
});

test('首批箱完整前段可读，坏件范围与截断尾件分别列出，好件继续可接收', () => {
  const opened = openAnyLot(sc.firstBatch);
  assert.equal(opened.format, 'SKL1');
  assert.deepEqual(opened.entries.map(entry => [entry.serial, entry.state]), [
    ['grid-a', 'complete'], ['grid-b', 'bad-payload'], ['grid-c', 'incomplete'],
  ]);
  const cEntry = opened.entries[2]!;
  assert.equal(cEntry.received, cEntry.bytes - 40);
  assert.deepEqual(opened.available.map(envelope => envelope.serial), ['grid-a']);
  const intake = acceptDeliveries(opened.available, 14);
  assert.deepEqual(intake.selected.A?.serial, 'grid-a');
  assert.deepEqual(intake.absent, ['B', 'C']);
  const bTrace = traceSerial(sc.ledger, 'grid-b')!;
  assert.ok(bTrace.damagedRanges.some(range => range.serial === 'grid-b' && range.kind === 'bad-payload'));
  const cTrace = traceSerial(sc.ledger, 'grid-c')!;
  assert.ok(cTrace.damagedRanges.some(range => range.serial === 'grid-c' && range.kind === 'incomplete'));
  assert.ok(sc.ledger.damagedRanges.some(range => range.serial === 'grid-b' && range.kind === 'bad-payload'));
  assert.ok(sc.ledger.damagedRanges.some(range => range.serial === 'grid-c' && range.kind === 'incomplete'));
});

test('新旧两种编码的同一原件只确认一次实物交付，同收件号换件形成冲突双变体', () => {
  const {ledger} = sc;
  assert.equal(ledger.confirmations.length, 4); // PA、PB0、PB1、PC
  const a = ledger.confirmations.find(c => c.serials.includes('grid-a'))!;
  assert.deepEqual(a.encodings.sort(), ['SKT1', 'SKT2']);
  assert.equal(a.occurrences, 5);
  const c = ledger.confirmations.find(c => c.serials.includes('grid-c'))!;
  assert.deepEqual(c.encodings.sort(), ['SKT1', 'SKT2']);
  const bTrace = traceSerial(ledger, 'grid-b')!;
  assert.equal(bTrace.conflict, true);
  assert.equal(bTrace.variants.length, 2);
  const [b0, b1] = bTrace.variants.sort((x, y) => x.physical.localeCompare(y.physical));
  assert.notEqual(b0!.physical, b1!.physical);
  assert.ok(b0!.trialRounds.some(round => round.receipt === sha(sc.oldReceipt)));
  assert.ok(b1!.trialRounds.some(round => round.receipt === sha(sc.newReceipt)));
  const report = serialTraceReport(ledger, 'grid-b');
  assert.equal(report.found, true);
  assert.ok(report.variants.every(variant => variant.sources.length >= 2));
  const aTrace = traceSerial(ledger, 'grid-a')!;
  assert.equal(aTrace.conflict, false);
  assert.equal(aTrace.variants.length, 1);
});

test('同收件号不同内容可查清各自来源与完成试贴的轮次，旧复检不能沿用的原因明确', () => {
  assert.equal(sc.carryB.sets[0]!.verdicts.length, 120);
  assert.ok(sc.bVerdicts.every(verdict => !verdict.reusable));
  assert.ok(sc.bVerdicts.some(verdict => verdict.reasons.some(reason => reason.includes('来件已替换'))));
  assert.ok(sc.bVerdicts.every(verdict => !verdict.matchesCurrentRound));
  assert.equal(sc.carryB.blocked.length, 120);
  // 未被替换、仅更换编码投递的 A/C 实物，其旧复检仍适用当前板面与来件，
  // 但不属于本轮动作，展示资格仍需本轮独立复检。
  assert.ok(sc.carryA.sets[0]!.verdicts.every(verdict => verdict.reusable));
  assert.ok(sc.carryC.sets[0]!.verdicts.every(verdict => verdict.reusable));
  assert.ok(sc.carryA.sets[0]!.verdicts.every(verdict => !verdict.matchesCurrentRound));
  assert.equal(sc.carryA.reusableNotes.length, 120);
});

test('只收到 B 区域资料的接班人可独立验证试贴实物、120 件独立好件与冲突范围', () => {
  const opened = openZoneHandover(sc.zone, 'b-zone');
  assert.equal(opened.verification.verified, true, JSON.stringify({
    lineage: opened.verification.actionLineage.filter(x => !x.fingerprintMatched || !x.piecePresent).slice(0, 2),
    clearance: opened.verification.clearance.allCleared,
    legacy: opened.verification.legacy.filter(x => !x.consistent).slice(0, 2),
  }));
  assert.equal(opened.document.objects.length, 1);
  assert.equal(opened.document.objects[0]!.serial, 'grid-b');
  assert.equal(opened.document.objects[0]!.physical, sc.ledger.traces.find(t => t.serial === 'grid-b')!.variants
    .find(v => v.encodings.includes('SKT2'))!.physical);
  assert.equal(opened.verification.actionLineage.length, 240);
  assert.ok(opened.verification.actionLineage.every(check => check.fingerprintMatched && check.piecePresent));
  assert.equal(opened.verification.clearance.rows.length, 120);
  assert.ok(opened.verification.clearance.rows.every(row => row.status === 'cleared'));
  assert.equal(opened.verification.clearance.discardedNotes.length, 0);
  assert.deepEqual(opened.verification.conflicts, [{serial: 'grid-b', conflict: true, physicalCount: 2, variants: 2}]);
  assert.equal(opened.verification.legacy.length, 120);
  assert.ok(opened.verification.legacy.every(check =>
    check.consistent && !check.storedReusable && !check.recomputedReusable));
  assert.equal(opened.document.goodPieces.length, 120);
  assert.throws(() => openZoneHandover(sc.zone, 'a-zone'), /不属于接收负责区域/);
  const tampered = Buffer.from(sc.zone);
  tampered[200] ^= 0x01;
  assert.throws(() => openZoneHandover(tampered), /摘要不符/);
});

test('CLI 新命令在临时目录完成紧凑装箱、追查裁决与区域交接', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'pq014-cli-'));
  try {
    const inDir = join(dir, 'in');
    const outDir = join(dir, 'out');
    await mkdir(inDir, { recursive: true });
    await mkdir(outDir, { recursive: true });
    await writeFile(join(inDir, 'board.json'), JSON.stringify(BOARD));
    await writeFile(join(inDir, 'B1.sheet.json'), JSON.stringify(sc.sheets.B1));
    await writeFile(join(inDir, 'arrivals-old.json'), JSON.stringify(sc.oldEnvelopes.map(e => ({
      serial: e.serial, claimedLayer: e.claimedLayer, claimedEdition: e.claimedEdition,
      file: join(inDir, e.serial + '.skt'),
    }))));
    await writeFile(join(inDir, 'arrivals-new.json'), JSON.stringify(sc.newEnvelopes.map(e => ({
      serial: e.serial, claimedLayer: e.claimedLayer, claimedEdition: e.claimedEdition,
      file: join(inDir, e.serial + '.skt2'), ...(e.ref ? {refFingerprint: e.ref} : {}),
    }))));
    for (const env of sc.oldEnvelopes) {
      await writeFile(join(inDir, env.serial + '.skt'), env.raw);
    }
    for (const env of sc.newEnvelopes) {
      await writeFile(join(inDir, env.serial + '.skt2'), env.raw);
    }
    await writeFile(join(inDir, 'actions-new.json'), JSON.stringify(sc.newActions));
    await writeFile(join(inDir, 'notes-new-b.json'), JSON.stringify(sc.newNotes.filter(n => n.layer === 'B')));
    await writeFile(join(inDir, 'notes-old-b.json'), JSON.stringify(sc.oldBNotes));
    await writeFile(join(outDir, 'new.krc'), sc.newReceipt);
    await writeFile(join(outDir, 'old.krc'), sc.oldReceipt);
    await writeFile(join(outDir, 'old.skl'), sc.oldBox);
    await writeFile(join(outDir, 'new.skl2'), sc.newBox);
    await writeFile(join(outDir, 'first-batch.skl'), sc.firstBatch);
    const manifest = {
      packages: [
        {label: 'old-box', kind: 'lot', path: join(outDir, 'old.skl')},
        {label: 'first-batch-damaged', kind: 'lot', path: join(outDir, 'first-batch.skl')},
        {label: 'new-supplement', kind: 'lot', path: join(outDir, 'new.skl2')},
        {label: 'old-receipt', kind: 'receipt', path: join(outDir, 'old.krc')},
        {label: 'current-receipt', kind: 'receipt', path: join(outDir, 'new.krc')},
      ],
      currentReceipt: join(outDir, 'new.krc'),
      legacy: [{label: 'old-b-round', notes: join(inDir, 'notes-old-b.json'), receipt: join(outDir, 'old.krc')}],
    };
    await writeFile(join(inDir, 'ledger-manifest.json'), JSON.stringify(manifest));
    const zoneConfig = {
      zone: 'b-zone', receipt: join(outDir, 'new.krc'), scopeLayers: ['B'],
      notes: join(inDir, 'notes-new-b.json'),
      ledgerManifest: join(inDir, 'ledger-manifest.json'),
      conflictSerials: ['grid-b'],
      legacy: [{label: 'old-b-round', notes: join(inDir, 'notes-old-b.json'), receipt: join(outDir, 'old.krc')}],
    };
    await writeFile(join(inDir, 'zone-config.json'), JSON.stringify(zoneConfig));

    const packed = await dispatch('pack-compact', [join(inDir, 'B1.sheet.json'), join(outDir, 'B1.cli.skt2')]) as any;
    assert.equal(packed.encoding, 'SKT2');
    const compactLot = await dispatch('pack-compact-lot', [join(inDir, 'arrivals-new.json'), join(outDir, 'cli-new.skl2')]) as any;
    assert.equal(compactLot.container, 'SKL2');
    const traced = await dispatch('trace', [join(inDir, 'ledger-manifest.json'), 'grid-b']) as any;
    assert.equal(traced.conflict, true);
    assert.equal(traced.reuse.blocked.length, 120);
    const sent = await dispatch('send-zone', [join(inDir, 'zone-config.json'), join(outDir, 'zone.kzh1')]) as any;
    assert.equal(sent.verified, true);
    assert.equal(sent.clearanceAllCleared, true);
    const received = await dispatch('receive-zone', [join(outDir, 'zone.kzh1'), 'b-zone']) as any;
    assert.equal(received.verification.verified, true);
    await assert.rejects(dispatch('receive-zone', [join(outDir, 'zone.kzh1'), 'wrong-zone']), /不属于接收负责区域/);
  } finally {
    await rm(dir, {recursive: true, force: true});
  }
});
