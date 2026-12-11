import { pathToFileURL } from 'node:url';
import { issueReceipt, reopenReceipt, review } from './archive/kit-receipt.js';
import { exportShow,openShow } from './archive/show-copy.js';
import { openLot,packLot,openAnyLot,packCompactLot,MAX_LOT,MAX_COMPACT_LOT } from './archive/delivery-lot.js';
import { buildDeliveryLedger, serialTraceReport, type Ledger, type LedgerPackageInput } from './archive/ledger.js';
import { evaluateCarryOver } from './archive/carry-over.js';
import { exportZoneHandover, openZoneHandover, type ZoneLegacySet } from './archive/zone-copy.js';
import { evaluateLegacyRecords, FingerprintIndex, type RecordVerdict } from './desk/record-validity.js';
import { collectVisible,inspectEditionChange } from './desk/edition-review.js';
import { reworkList } from './desk/diagnostics.js';
import { resolveInspections, type InspectionNote } from './desk/reinspection.js';
import { pickSurface,surveySurface } from './desk/surface.js';
import { assemblyPlan, type Board, type Assembly } from './desk/assembly.js';
import { attendance, compareEditions, sceneOf } from './desk/inspection.js';
import { acceptDeliveries, MAX_DELIVERIES, MAX_SOURCE_BYTES, type Envelope, type Layer } from './desk/intake.js';
import { installResult, readJSON, readLocal } from './io.js';
import { openSheet, packSheet, packCompactSheet } from './sheet.js';
import type { Outcome } from './desk/trials.js';

const USAGE = [
  'pack SHEET_JSON DESTINATION [FORMAT]            # FORMAT: skt1(默认) | skt2|compact|delta',
  'pack-compact SHEET_JSON DESTINATION [CODEC]      # SKT2 紧凑层，CODEC: deflate(默认) | delta',
  'inspect SHEET                                    # 自动识别 SKT1/SKT2',
  'inventory BOARD ARRIVALS',
  'trial BOARD ARRIVALS PARTICIPANT ACTIONS',
  'rework BOARD ARRIVALS PARTICIPANT ACTIONS',
  'issue BOARD ARRIVALS PARTICIPANT ACTIONS DESTINATION',
  'verify RECEIPT',
  'area RECEIPT X Y WIDTH HEIGHT',
  'compare BEFORE_RECEIPT AFTER_RECEIPT',
  'pack-lot ARRIVALS OUTPUT [FORMAT]               # FORMAT: skl1(默认旧箱) | skl2|compact(紧凑箱)',
  'pack-compact-lot ARRIVALS OUTPUT                # SKL2 紧凑整箱（含实物对照身份）',
  'lot LOT                                          # 自动识别 SKL1/SKL2 并列出条目状态',
  'receive-lot LOT [BOARD]                         # 列出坏件/截断范围并接收可核对好件',
  'trace LEDGER_MANIFEST [SERIAL]                  # 同收件号各内容的来源/试贴轮次/旧复检裁决',
  'reconcile LEDGER_MANIFEST                       # 两种编码同一原件只确认一次实物交付',
  'legacy-check CONFIG                             # 裁决旧复检能否沿用：{currentReceipt,legacy:[{notes,receipt?}]}',
  'reinspect RECEIPT NOTES',
  'send-show INPUT_LIST OUTPUT',
  'receive-show FILE [STATION]',
  'send-zone ZONE_CONFIG OUTPUT                    # 仅含本负责区域资料的接班人交接件',
  'receive-zone FILE [ZONE]                        # 独立验证试贴实物、独立好件与冲突范围',
  'review-change BEFORE_RECEIPT AFTER_RECEIPT CHECKPOINTS',
  'coverage RECEIPT REGIONS',
  'surface RECEIPT X Y WIDTH HEIGHT',
  'pick RECEIPT X Y',
];

async function access(path: string) {
  const list = await readJSON(path);
  if (!Array.isArray(list) || !list.length || list.length>MAX_DELIVERIES) {
    throw new RangeError('到件清单无效');
  }
  const result: Envelope[] = [];
  let remaining = MAX_SOURCE_BYTES;
  for (const item of list) {
    const {serial, claimedLayer, claimedEdition, file} = item;
    if (typeof file!=='string' || !file) {
      throw new RangeError('到件清单缺少原始层文件路径');
    }
    const raw = await readLocal(file,remaining);
    remaining -= raw.length;
    const envelope: Envelope = {serial,claimedLayer,claimedEdition,raw};
    if (typeof item.batch==='string') envelope.batch=item.batch;
    if (typeof item.refFingerprint==='string') envelope.ref=item.refFingerprint;
    if (typeof item.ref==='string') envelope.ref=item.ref;
    if (typeof item.physical==='string') envelope.physical=item.physical;
    result.push(envelope);
  }
  return result;
}

function count(args: string[], expected: number) {
  if (args.length!==expected) {
    throw new RangeError('命令参数数量无效');
  }
}

function encodeSheet(sheet: unknown, token?: string): {raw: Buffer; encoding: 'SKT1'|'SKT2'; codec?: 'delta'|'deflate'} {
  const format = (token ?? 'skt1').toLowerCase();
  const value = sheet as Parameters<typeof packSheet>[0];
  if (format==='skt1' || format==='old' || format==='v1' || format==='1') {
    return {raw: packSheet(value), encoding:'SKT1'};
  }
  if (format==='delta') {
    return {raw: packCompactSheet(value, {codec:'delta'}), encoding:'SKT2', codec:'delta'};
  }
  if (format==='skt2' || format==='compact' || format==='new' || format==='v2' || format==='deflate' || format==='2') {
    return {raw: packCompactSheet(value), encoding:'SKT2', codec:'deflate'};
  }
  throw new RangeError('不支持的层编码格式：'+token);
}

async function loadLedgerPackages(manifestPath: string): Promise<LedgerPackageInput[]> {
  const manifest = await readJSON(manifestPath);
  if (!manifest || !Array.isArray(manifest.packages) || !manifest.packages.length) {
    throw new RangeError('台账清单需要非空 packages 数组');
  }
  const packages: LedgerPackageInput[] = [];
  for (const row of manifest.packages) {
    const label = String(row.label ?? row.path ?? 'package-' + (packages.length+1));
    const kind = String(row.kind ?? 'lot');
    if (kind==='envelopes') {
      packages.push({label, kind:'envelopes', envelopes:await access(String(row.path))});
    } else if (kind==='receipt') {
      packages.push({label, kind:'receipt', raw:await readLocal(String(row.path),1_200_000)});
    } else if (kind==='sheet') {
      const raw = await readLocal(String(row.path),MAX_SOURCE_BYTES);
      const input: Extract<LedgerPackageInput,{kind:'sheet'}> = {label, kind:'sheet', raw, serial:String(row.serial)};
      if (row.claimedLayer==='A'||row.claimedLayer==='B'||row.claimedLayer==='C') {
        input.claimedLayer = row.claimedLayer;
      }
      if (Number.isInteger(row.claimedEdition)) {
        input.claimedEdition = row.claimedEdition;
      }
      packages.push(input);
    } else {
      packages.push({label, kind:'lot', raw:await readLocal(String(row.path),MAX_COMPACT_LOT)});
    }
  }
  return packages;
}

interface ZoneCurrent {
  board: Board;
  participant: string;
  outcome: Outcome;
  plan: Assembly;
  intake: ReturnType<typeof acceptDeliveries>;
  sources: Envelope[];
  receiptRaw?: Buffer;
}

async function loadZoneLegacy(rawLegacy: unknown, current: ZoneCurrent, scopeLayers: Set<string>): Promise<ZoneLegacySet[]> {
  if (!Array.isArray(rawLegacy)) {
    return [];
  }
  const sets: ZoneLegacySet[] = [];
  for (const [i,row] of rawLegacy.entries()) {
    const allNotes = await readJSON(String(row.notes)) as InspectionNote[];
    if (!Array.isArray(allNotes)) {
      throw new RangeError('旧复检单清单无效');
    }
    const label = String(row.label ?? `legacy-${i+1}`);
    const notes = allNotes.filter(note => scopeLayers.has(note.layer));
    let legacyBoard: Board = current.board;
    let verdicts: RecordVerdict[];
    if (row.receipt) {
      const legacyRaw = await readLocal(String(row.receipt),1_200_000);
      const legacyOpened = reopenReceipt(legacyRaw);
      legacyBoard = legacyOpened.board;
      if (current.receiptRaw) {
        const report = evaluateCarryOver(current.receiptRaw, [{label, notes, receipt: legacyRaw}]);
        verdicts = report.sets[0]!.verdicts;
      } else {
        const index = new FingerprintIndex();
        for (const source of current.sources) {
          index.addRaw(source.raw);
        }
        for (const env of legacyOpened.sources) {
          index.addRaw(env.raw);
        }
        verdicts = evaluateLegacyRecords({
          board: current.board, participant: current.participant, outcome: current.outcome,
          selected: current.intake.selected, index, legacyBoard,
        }, notes);
      }
    } else {
      const index = new FingerprintIndex();
      for (const source of current.sources) {
        index.addRaw(source.raw);
      }
      verdicts = evaluateLegacyRecords({
        board: current.board, participant: current.participant, outcome: current.outcome,
        selected: current.intake.selected, index,
      }, notes);
    }
    sets.push({label, board: legacyBoard, notes, verdicts});
  }
  return sets;
}

export async function dispatch(name: string | undefined, args: string[]) {
  if (name===undefined || name==='help' || name==='--help') {
    return {usage:USAGE};
  }
  if (name==='pack') {
    if (args.length<2 || args.length>3) throw new RangeError('命令参数数量无效');
    const sheet = await readJSON(args[0]!);
    const encoded = encodeSheet(sheet, args[2]);
    await installResult(args[1]!,encoded.raw);
    return {bytes:encoded.raw.length, encoding:encoded.encoding, ...(encoded.codec?{codec:encoded.codec}:{})};
  }
  if (name==='pack-compact' || name==='pack-v2' || name==='pack2') {
    if (args.length<2 || args.length>3) throw new RangeError('命令参数数量无效');
    const sheet = await readJSON(args[0]!);
    const codec = args[2]==='delta' ? 'delta' as const : 'deflate' as const;
    const raw = packCompactSheet(sheet as Parameters<typeof packCompactSheet>[0], {codec});
    await installResult(args[1]!,raw);
    return {bytes:raw.length, encoding:'SKT2', codec};
  }
  if (name==='inspect') {
    count(args,1);
    return openSheet(await readLocal(args[0]!,MAX_SOURCE_BYTES));
  }
  if (name==='inventory') {
    count(args,2);
    const board = await readJSON(args[0]!);
    const inbox = acceptDeliveries(await access(args[1]!),board.edition);
    return attendance(inbox,assemblyPlan(inbox,board));
  }
  if (name==='issue' || name==='trial' || name==='rework') {
    count(args,name==='issue'?5:4);
    const board = await readJSON(args[0]!);
    const input = await access(args[1]!);
    const actions = await readJSON(args[3]!);
    if (name!=='issue') {
      const result=review(board,input,args[2]!,actions);
      return name==='trial'?result:reworkList(result.intake,result.plan,result.outcome);
    }
    const raw = issueReceipt(board,input,args[2]!,actions);
    await installResult(args[4]!,raw);
    return {bytes:raw.length};
  }
  if (name==='pack-lot') {
    if (args.length<2 || args.length>3) throw new RangeError('命令参数数量无效');
    const items = await access(args[0]!);
    const format = (args[2] ?? 'skl1').toLowerCase();
    if (format==='skl1' || format==='old' || format==='v1' || format==='1') {
      const raw=packLot(items);
      await installResult(args[1]!,raw);
      return {bytes:raw.length, container:'SKL1'};
    }
    if (format==='skl2' || format==='compact' || format==='new' || format==='v2' || format==='2') {
      const raw=packCompactLot(items);
      await installResult(args[1]!,raw);
      return {bytes:raw.length, container:'SKL2'};
    }
    throw new RangeError('不支持的整箱格式：'+args[2]);
  }
  if (name==='pack-compact-lot' || name==='pack-lot-compact' || name==='pack-new-lot' || name==='pack-lot2' || name==='compact-lot') {
    count(args,2);
    const raw=packCompactLot(await access(args[0]!));
    await installResult(args[1]!,raw);
    return {bytes:raw.length, container:'SKL2'};
  }
  if (name==='lot' || name==='open-lot') {
    count(args,1);
    const scanned=openAnyLot(await readLocal(args[0]!,MAX_COMPACT_LOT));
    return {format:scanned.format,directory:scanned.directory,expectedBytes:scanned.expectedBytes,entries:scanned.entries};
  }
  if (name==='receive-lot') {
    if (args.length<1 || args.length>2) throw new RangeError('命令参数数量无效');
    const scanned=openAnyLot(await readLocal(args[0]!,MAX_COMPACT_LOT));
    const result: Record<string, unknown> = {
      format:scanned.format, directory:scanned.directory, expectedBytes:scanned.expectedBytes,
      entries:scanned.entries.map(entry=>({serial:entry.serial,claimedLayer:entry.claimedLayer,
        claimedEdition:entry.claimedEdition,bytes:entry.bytes,received:entry.received,
        state:entry.state,offset:entry.offset,
        ...('encoding' in entry?{encoding:entry.encoding,physical:entry.physical,ref:entry.ref}:{})})),
      availableCount:scanned.available.length,
    };
    if (args[1]) {
      const board = await readJSON(args[1]!);
      const inbox = acceptDeliveries(scanned.available as Envelope[], board.edition);
      result.inventory = attendance(inbox,assemblyPlan(inbox,board));
    }
    return result;
  }
  if (name==='trace' || name==='trace-serial' || name==='serial-trace' || name==='trace-origin') {
    if (args.length<1 || args.length>2) throw new RangeError('命令参数数量无效');
    const manifest = await readJSON(args[0]!);
    const ledger = buildDeliveryLedger(await loadLedgerPackages(args[0]!));
    if (args[1]) {
      const report = serialTraceReport(ledger,args[1]!);
      if (manifest && typeof manifest.currentReceipt==='string' && Array.isArray(manifest.legacy)) {
        const currentRaw = await readLocal(manifest.currentReceipt,1_200_000);
        const sets = [];
        for (const [i,row] of manifest.legacy.entries()) {
          const notes = await readJSON(String(row.notes)) as InspectionNote[];
          const receipt = row.receipt ? await readLocal(String(row.receipt),1_200_000) : undefined;
          sets.push({label:String(row.label??`legacy-${i+1}`),notes,...(receipt?{receipt}:{})});
        }
        return {...report, reuse:evaluateCarryOver(currentRaw,sets)};
      }
      return report;
    }
    return ledger;
  }
  if (name==='reconcile' || name==='ledger' || name==='delivery-ledger' || name==='reconcile-deliveries' || name==='cross-reference') {
    count(args,1);
    const ledger = buildDeliveryLedger(await loadLedgerPackages(args[0]!));
    return {
      physicalDeliveries:ledger.confirmations,
      damagedRanges:ledger.damagedRanges,
      trialRounds:ledger.trialRounds.map(round=>({receipt:round.receipt,participant:round.participant,
        edition:round.edition,confirmed:round.confirmed,outcomeFingerprint:round.outcomeFingerprint,
        reviewCount:round.uses.length})),
      serials:ledger.traces.map(trace=>({serial:trace.serial,conflict:trace.conflict,
        physicalCount:trace.physicalCount,
        variants:trace.variants.map(variant=>({physical:variant.physical,layer:variant.layer,
          edition:variant.edition,encodings:variant.encodings,digests:variant.digests,
          pieceIds:variant.pieceIds,complete:variant.complete,sourceCount:variant.sources.length,
          trialRounds:variant.trialRounds.map(round=>round.receipt)}))})),
    };
  }
  if (name==='legacy-check' || name==='carry-over' || name==='reuse-check') {
    count(args,1);
    const config = await readJSON(args[0]!);
    if (typeof config.currentReceipt!=='string' || !Array.isArray(config.legacy)) {
      throw new RangeError('旧记录裁决配置需要 currentReceipt 与 legacy 数组');
    }
    const currentRaw = await readLocal(config.currentReceipt,1_200_000);
    const sets = [];
    for (const [i,row] of config.legacy.entries()) {
      const notes = await readJSON(String(row.notes)) as InspectionNote[];
      const receipt = row.receipt ? await readLocal(String(row.receipt),1_200_000) : undefined;
      sets.push({label:String(row.label??`legacy-${i+1}`),notes,...(receipt?{receipt}:{})});
    }
    return evaluateCarryOver(currentRaw,sets);
  }
  if (name==='reinspect') {
    count(args,2);
    const opened=reopenReceipt(await readLocal(args[0]!,1_200_000));
    return resolveInspections(opened.intake,opened.plan,opened.outcome,await readJSON(args[1]!));
  }
  if (name==='send-show') {
    count(args,2);
    const list=await readJSON(args[0]!);
    if (!Array.isArray(list) || list.length<1 || list.length>16) {
      throw new RangeError('展台交接清单无效');
    }
    let remaining=3*1024*1024;
    const items=[];
    for (const row of list) {
      const receipt=await readLocal(row.receipt,Math.min(1_200_000,remaining));
      const notes=await readJSON(row.notes);
      remaining-=receipt.length;
      items.push({station:row.station,receipt,notes});
    }
    const raw=exportShow(items);
    await installResult(args[1]!,raw);
    return {bytes:raw.length};
  }
  if (name==='receive-show') {
    if (args.length<1 || args.length>2) {
      throw new RangeError('展台交接读取需提供文件和可选接收点');
    }
    return openShow(await readLocal(args[0]!,3*1024*1024),args[1]);
  }
  if (name==='send-zone' || name==='zone-send' || name==='send-area' || name==='area-send') {
    count(args,2);
    const config = await readJSON(args[0]!);
    const zone = String(config.zone ?? '');
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(zone)) {
      throw new RangeError('区域交接配置缺少有效 zone');
    }
    let current: ZoneCurrent;
    let receiptDigest: string | null = null;
    if (typeof config.receipt==='string') {
      const receiptRaw = await readLocal(config.receipt,1_200_000);
      const opened = reopenReceipt(receiptRaw);
      receiptDigest = opened.receipt;
      current = {board:opened.board,participant:opened.participant,outcome:opened.outcome,
        plan:opened.plan,intake:opened.intake,sources:opened.sources,receiptRaw};
    } else {
      if (typeof config.board!=='string' || typeof config.arrivals!=='string'
          || typeof config.actions!=='string' || typeof config.participant!=='string') {
        throw new RangeError('区域交接需要 receipt，或 board/arrivals/actions/participant');
      }
      const board = await readJSON(config.board);
      const sources = await access(config.arrivals);
      const actions = await readJSON(config.actions);
      const verdict = review(board,sources,config.participant,actions);
      current = {board:verdict.board,participant:config.participant,outcome:verdict.outcome,
        plan:verdict.plan,intake:verdict.intake,sources};
    }
    const scopeLayers: string[] = Array.isArray(config.scopeLayers)
      ? config.scopeLayers.map(String)
      : [...new Set(current.sources.map(source=>source.claimedLayer))];
    const scopeSerials: string[] = Array.isArray(config.scopeSerials)
      ? config.scopeSerials.map(String) : [];
    const scopeSet = new Set<string>([...scopeLayers,...scopeSerials]);
    const sources = current.sources.filter(source =>
      scopeLayers.includes(source.claimedLayer) || scopeSerials.includes(source.serial));
    if (!sources.length) {
      throw new RangeError('负责区域内没有可交接的来件');
    }
    const layerOfSerial = new Map(sources.map(source=>[source.serial,source.claimedLayer]));
    const actionLayers = new Set<string>([
      ...scopeLayers,
      ...scopeSerials.map(serial=>layerOfSerial.get(serial)).filter((layer): layer is Layer=>Boolean(layer)),
    ]);
    const actionsScoped = current.outcome.accepted.filter(action=>actionLayers.has(action.layer));
    const notesAll = await readJSON(config.notes) as InspectionNote[];
    if (!Array.isArray(notesAll)) {
      throw new RangeError('区域复检单清单无效');
    }
    const notesScoped = notesAll.filter(note=>actionLayers.has(note.layer));
    let ledger: Ledger | undefined;
    if (typeof config.ledger==='string') {
      const ledgerRaw = await readLocal(config.ledger, 16*1024*1024);
      ledger = JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(ledgerRaw)) as Ledger;
    } else if (typeof config.ledgerManifest==='string') {
      ledger = buildDeliveryLedger(await loadLedgerPackages(config.ledgerManifest));
    }
    const legacySets = await loadZoneLegacy(config.legacy,current,actionLayers);
    const raw = exportZoneHandover({
      zone, board:current.board, participant:current.participant, outcome:current.outcome,
      plan:current.plan, sources, actions:actionsScoped, notes:notesScoped,
      ...(ledger?{ledger}:{}),
      ...(Array.isArray(config.conflictSerials)?{conflictSerials:config.conflictSerials.map(String)}:{}),
      legacySets, currentReceipt:receiptDigest,
    });
    await installResult(args[1]!,raw);
    const check = openZoneHandover(raw);
    return {bytes:raw.length, fingerprint:check.fingerprint, zone:check.zone,
      verified:check.verification.verified,
      clearanceAllCleared:check.verification.clearance.allCleared,
      objects:check.document.objects.map(object=>({serial:object.serial,layer:object.layer,
        encoding:object.encoding,digest:object.digest,physical:object.physical})),
      goodPieces:check.document.goodPieces,
      conflicts:check.verification.conflicts,
      legacy:check.verification.legacy.map(item=>({set:item.set,id:item.id,
        storedReusable:item.storedReusable,recomputedReusable:item.recomputedReusable,consistent:item.consistent})),
      actionLineage:check.verification.actionLineage.map(item=>({index:item.index,layer:item.layer,
        piece:item.piece,matched:item.fingerprintMatched&&item.piecePresent})),
    };
  }
  if (name==='receive-zone' || name==='zone-receive' || name==='receive-area' || name==='area-receive') {
    if (args.length<1 || args.length>2) {
      throw new RangeError('区域交接读取需提供文件和可选区域标记');
    }
    return openZoneHandover(await readLocal(args[0]!,4*1024*1024),args[1]);
  }
  if (name==='review-change') {
    count(args,3);
    const before=reopenReceipt(await readLocal(args[0]!,1_200_000));
    const after=reopenReceipt(await readLocal(args[1]!,1_200_000));
    return inspectEditionChange(before,after,await readJSON(args[2]!));
  }
  if (name==='coverage') {
    count(args,2);
    const receipt=reopenReceipt(await readLocal(args[0]!,1_200_000));
    const areas=await readJSON(args[1]!);
    if (!Array.isArray(areas) || areas.length<1 || areas.length>80) {
      throw new RangeError('抽查区域必须在 1 到 80 项之间');
    }
    return collectVisible(areas.map(region=>surveySurface(receipt.plan,region)));
  }
  if (name==='surface' || name==='pick') {
    count(args,name==='surface'?5:3);
    const receipt=reopenReceipt(await readLocal(args[0]!,1_200_000));
    const [x,y,width,height]=args.slice(1).map(Number);
    return name==='pick'?pickSurface(receipt.plan,x!,y!):surveySurface(receipt.plan,{x:x!,y:y!,width:width!,height:height!});
  }
  if (name==='area' || name==='verify' || name==='compare') {
    count(args,name==='compare'?2:name==='verify'?1:5);
    const first = reopenReceipt(await readLocal(args[0]!,1_200_000));
    if (name==='verify') {
      return first;
    }
    if (name==='area') {
      if (!args.slice(1).every(value=>/^-?\d{1,5}$/.test(value))) {
        throw new RangeError('查验区域需要四个有效整数');
      }
      const [x,y,width,height] = args.slice(1).map(Number);
      return sceneOf(first.plan,{x:x!,y:y!,width:width!,height:height!});
    }
    const next = reopenReceipt(await readLocal(args[1]!,1_200_000));
    return compareEditions(first.plan,next.plan);
  }
  throw new RangeError('不识别的办理命令：'+name);
}

export async function main(argv: string[]) {
  try {
    process.stdout.write(JSON.stringify(await dispatch(argv[0],argv.slice(1)),null,2)+'\n');
    return 0;
  } catch (error) {
    process.stderr.write(JSON.stringify({error:error instanceof Error?error.message:String(error)})+'\n');
    return 1;
  }
}

if (process.argv[1] && import.meta.url===pathToFileURL(process.argv[1]).href) {
  process.exitCode = await main(process.argv.slice(2));
}
