import { createHash } from 'node:crypto';
import { physicalIdOfRaw, sniffSheetEncoding } from '../sheet.js';
import { LAYERS, MAX_DELIVERIES, MAX_SOURCE_BYTES, type Envelope } from '../desk/intake.js';

const LOT = Buffer.from('SKL1');
const LOT2 = Buffer.from('SKL2');
const SIGNATURE = 32;
const MAX_SERIAL = 32;
const MAX_HEADER = 9 + MAX_DELIVERIES * (40 + MAX_SERIAL);
export const MAX_LOT = MAX_HEADER + SIGNATURE + MAX_SOURCE_BYTES;
export const MAX_COMPACT_LOT = MAX_SOURCE_BYTES + 128 * 1024;
const HEX64 = /^[0-9a-f]{64}$/;

export class LotError extends Error {
  constructor(readonly offset: number, message: string) {
    super(message);
  }
}

export interface Descriptor {
  serial:string;
  claimedLayer:Envelope['claimedLayer'];
  claimedEdition:number;
  bytes:number;
  offset:number;
  fingerprint:string;
}

export interface LotEntry extends Descriptor {
  received: number;
  state: 'complete' | 'bad-payload' | 'incomplete';
}

function sha(data:Buffer) {
  return createHash('sha256').update(data).digest();
}

class TableReader {
  position=0;
  constructor(private readonly source:Buffer) {}

  field(size:number):Buffer {
    if (size<0 || this.position+size>this.source.length) {
      throw new LotError(this.position,'整箱目录未收全');
    }
    const at=this.position;
    this.position+=size;
    return this.source.subarray(at,this.position);
  }

  byte() {
    return this.field(1)[0]!;
  }

  short() {
    return this.field(2).readUInt16LE();
  }

  word() {
    return this.field(4).readUInt32LE();
  }
}

function encodeItem(row:Envelope) {
  const layer=LAYERS.indexOf(row.claimedLayer);
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(row.serial) || layer===-1
      || !Number.isInteger(row.claimedEdition) || row.claimedEdition<1 || row.claimedEdition>65535
      || !Buffer.isBuffer(row.raw) || !row.raw.length) {
    throw new RangeError('整箱来件的标签或内容无效');
  }
  const label=Buffer.from(row.serial,'ascii');
  const entry=Buffer.alloc(8);
  entry.writeUInt8(label.length,0);
  entry.writeUInt8(layer,1);
  entry.writeUInt16LE(row.claimedEdition,2);
  entry.writeUInt32LE(row.raw.length,4);
  return Buffer.concat([entry,label,sha(row.raw)]);
}

export function packLot(items:Envelope[]) {
  if (!items.length || items.length>MAX_DELIVERIES) {
    throw new RangeError('整箱来件数超出允许范围');
  }
  const normalized=[...items].sort((a,b)=>a.serial.localeCompare(b.serial,'en'));
  const seen=new Set<string>();
  let total=0;
  const rows:Buffer[]=[];
  for (const row of normalized) {
    if (seen.has(row.serial)) {
      throw new RangeError('整箱目录不能有重复收件号');
    }
    seen.add(row.serial);
    rows.push(encodeItem(row));
    total+=row.raw.length;
    if (total>MAX_SOURCE_BYTES) {
      throw new RangeError('整箱原件超过字节预算');
    }
  }
  const header=Buffer.alloc(9);
  LOT.copy(header);
  header.writeUInt8(rows.length,4);
  header.writeUInt32LE(total,5);
  const directory=Buffer.concat([header,...rows]);
  return Buffer.concat([directory,sha(directory),...normalized.map(row=>row.raw)]);
}

export function describeLot(raw:Buffer) {
  if (!raw.length || raw.length>MAX_LOT) {
    throw new LotError(0,'整箱字节数无效');
  }
  const r=new TableReader(raw);
  if (!r.field(4).equals(LOT)) {
    throw new LotError(0,'整箱格式标识不支持');
  }
  const count=r.byte();
  const total=r.word();
  if (count<1 || count>MAX_DELIVERIES || total>MAX_SOURCE_BYTES) {
    throw new LotError(4,'整箱目录的数量或体积超限');
  }
  const records=[];
  let cumulative=0;
  let previous='';
  for (let pos=0;pos<count;pos++) {
    const at=r.position;
    const size=r.byte();
    const claimedLayer=LAYERS[r.byte()];
    const claimedEdition=r.short();
    const bytes=r.word();
    if (size<1 || size>MAX_SERIAL || !claimedLayer || !claimedEdition
        || !bytes || bytes>total-cumulative) {
      throw new LotError(at,'整箱目录中的原件说明无效');
    }
    const serial=r.field(size).toString('latin1');
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(serial) || previous.localeCompare(serial,'en')>=0) {
      throw new LotError(at,'整箱目录收件号不唯一或未排好次序');
    }
    records.push({serial,claimedLayer,claimedEdition,bytes,base:cumulative,fingerprint:r.field(SIGNATURE).toString('hex')});
    cumulative+=bytes;
    previous=serial;
  }
  if (cumulative!==total) {
    throw new LotError(r.position,'目录不能解释整箱标注的全部字节');
  }
  const digestAt=r.position;
  if (!r.field(SIGNATURE).equals(sha(raw.subarray(0,digestAt)))) {
    throw new LotError(digestAt,'整箱目录摘要不符');
  }
  const start=r.position;
  if (raw.length>start+total) {
    throw new LotError(start+total,'整箱尾部有未登记材料');
  }
  return {directory:fingerprintOfDirectory(raw,digestAt),payloadStart:start,expectedBytes:start+total,
    records:records.map(({base,...rest}):Descriptor=>({...rest,offset:start+base}))};
}

function fingerprintOfDirectory(raw:Buffer,digestAt:number) {
  return raw.subarray(digestAt,digestAt+SIGNATURE).toString('hex');
}

export function openLot(raw: Buffer) {
  const info=describeLot(raw);
  const entries:LotEntry[]=[];
  const available:Envelope[]=[];
  for (const record of info.records) {
    const {offset,bytes,serial,claimedLayer,claimedEdition,fingerprint}=record;
    const payload=raw.subarray(offset,offset+bytes);
    const state:LotEntry['state']=payload.length!==bytes?'incomplete':
      sha(payload).toString('hex')!==fingerprint?'bad-payload':'complete';
    entries.push({...record,received:payload.length,state});
    if (state==='complete') {
      available.push({serial,claimedLayer,claimedEdition,raw:Buffer.from(payload)});
    }
  }
  return {...info,entries,available};
}

// ── SKL2 紧凑整箱交接 ────────────────────────────────────────────────────────
// 目录使用变长压缩说明，并为每件来件携带与编码无关的 physical 身份，
// 以及可选的 ref（新旧交接件之间的显式对照摘要）。

export type LotEncoding = 'SKT1' | 'SKT2' | 'RAW';

export interface CompactLotItem extends Envelope {
  /** 显式对照到的旧编码原件摘要（sha256 of the old-format payload）。 */
  ref?: string;
  /** 与编码无关的实物身份；缺省时由可解析的层文件自动计算。 */
  physical?: string;
  batch?: string;
}

export interface CompactDescriptorRecord {
  serial:string;
  claimedLayer:Envelope['claimedLayer'];
  claimedEdition:number;
  bytes:number;
  offset:number;
  base:number;
  fingerprint:string;
  encoding:LotEncoding;
  physical:string;
  ref:string|null;
  batch:string|null;
}

export interface CompactLotEntry extends CompactDescriptorRecord {
  received:number;
  state:'complete'|'bad-payload'|'incomplete';
  actualDigest:string|null;
}

export interface CompactLotInfo {
  format:'SKL2';
  directory:string;
  payloadStart:number;
  expectedBytes:number;
  records:CompactDescriptorRecord[];
}

function encodingCode(encoding:LotEncoding) {
  return encoding==='SKT1'?1:encoding==='SKT2'?2:0;
}

function codeEncoding(code:number):LotEncoding {
  return code===1?'SKT1':code===2?'SKT2':'RAW';
}

function resolvePhysical(row:CompactLotItem):string {
  if (row.physical && HEX64.test(row.physical)) {
    return row.physical;
  }
  try {
    return physicalIdOfRaw(row.raw);
  } catch {
    return sha(row.raw).toString('hex');
  }
}

function encodeCompactItem(row:CompactLotItem) {
  const layer=LAYERS.indexOf(row.claimedLayer);
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(row.serial) || layer===-1
      || !Number.isInteger(row.claimedEdition) || row.claimedEdition<1 || row.claimedEdition>65535
      || !Buffer.isBuffer(row.raw) || !row.raw.length) {
    throw new RangeError('紧凑整箱来件的标签或内容无效');
  }
  if (row.ref!==undefined && !HEX64.test(row.ref)) {
    throw new RangeError('新旧交接对照摘要必须是 64 位十六进制');
  }
  if (row.physical!==undefined && !HEX64.test(row.physical)) {
    throw new RangeError('实物身份必须是 64 位十六进制');
  }
  if (row.batch!==undefined && !/^[a-z0-9][a-z0-9-]{0,31}$/.test(row.batch)) {
    throw new RangeError('批次标记无效');
  }
  const label=Buffer.from(row.serial,'ascii');
  const encoding=sniffSheetEncoding(row.raw) ?? 'RAW';
  const physical=resolvePhysical(row);
  const hasRef=row.ref!==undefined;
  const hasBatch=row.batch!==undefined;
  const fixed=Buffer.alloc(10);
  fixed.writeUInt8(label.length,0);
  fixed.writeUInt8(layer,1);
  fixed.writeUInt16LE(row.claimedEdition,2);
  fixed.writeUInt32LE(row.raw.length,4);
  fixed.writeUInt8(encodingCode(encoding),8);
  fixed.writeUInt8((hasRef?1:0)|(hasBatch?2:0),9);
  const parts=[fixed,label,sha(row.raw),Buffer.from(physical,'hex')];
  if (hasRef) {
    parts.push(Buffer.from(row.ref!,'hex'));
  }
  if (hasBatch) {
    const batch=Buffer.from(row.batch!,'ascii');
    const width=Buffer.from([batch.length]);
    parts.push(width,batch);
  }
  return {record:Buffer.concat(parts),physical,encoding};
}

export function packCompactLot(items:CompactLotItem[]):Buffer {
  if (!items.length || items.length>MAX_DELIVERIES) {
    throw new RangeError('紧凑整箱来件数超出允许范围');
  }
  const normalized=[...items].sort((a,b)=>a.serial.localeCompare(b.serial,'en'));
  const seen=new Set<string>();
  let total=0;
  const rows:Buffer[]=[];
  for (const row of normalized) {
    if (seen.has(row.serial)) {
      throw new RangeError('紧凑整箱目录不能有重复收件号');
    }
    seen.add(row.serial);
    rows.push(encodeCompactItem(row).record);
    total+=row.raw.length;
    if (total>MAX_SOURCE_BYTES) {
      throw new RangeError('紧凑整箱原件超过字节预算');
    }
  }
  const header=Buffer.alloc(9);
  LOT2.copy(header);
  header.writeUInt8(rows.length,4);
  header.writeUInt32LE(total,5);
  const directory=Buffer.concat([header,...rows]);
  return Buffer.concat([directory,sha(directory),...normalized.map(row=>row.raw)]);
}

export function describeCompactLot(raw:Buffer):CompactLotInfo {
  if (!raw.length || raw.length>MAX_COMPACT_LOT) {
    throw new LotError(0,'紧凑整箱字节数无效');
  }
  const r=new TableReader(raw);
  if (!r.field(4).equals(LOT2)) {
    throw new LotError(0,'紧凑整箱格式标识不支持');
  }
  const count=r.byte();
  const total=r.word();
  if (count<1 || count>MAX_DELIVERIES || total>MAX_SOURCE_BYTES) {
    throw new LotError(4,'紧凑整箱目录的数量或体积超限');
  }
  const records:CompactDescriptorRecord[]=[];
  let cumulative=0;
  let previous='';
  for (let pos=0;pos<count;pos++) {
    const at=r.position;
    const size=r.byte();
    const claimedLayer=LAYERS[r.byte()];
    const claimedEdition=r.short();
    const bytes=r.word();
    const encoding=codeEncoding(r.byte());
    const flags=r.byte();
    if (size<1 || size>MAX_SERIAL || !claimedLayer || !claimedEdition
        || !bytes || bytes>total-cumulative) {
      throw new LotError(at,'紧凑整箱目录中的原件说明无效');
    }
    const serial=r.field(size).toString('latin1');
    if (!/^[a-z][a-z0-9-]{0,31}$/.test(serial) || previous.localeCompare(serial,'en')>=0) {
      throw new LotError(at,'紧凑整箱目录收件号不唯一或未排好次序');
    }
    const fingerprint=r.field(SIGNATURE).toString('hex');
    const physical=r.field(SIGNATURE).toString('hex');
    if (!HEX64.test(physical)) {
      throw new LotError(at,'紧凑整箱实物身份无效');
    }
    const ref=(flags&1)?r.field(SIGNATURE).toString('hex'):null;
    let batch:string|null=null;
    if (flags&2) {
      const batchSize=r.byte();
      if (batchSize<1 || batchSize>32) {
        throw new LotError(at,'紧凑整箱批次标记无效');
      }
      batch=r.field(batchSize).toString('latin1');
    }
    records.push({serial,claimedLayer,claimedEdition,bytes,base:cumulative,
      fingerprint,encoding,physical,ref,batch,offset:0});
    cumulative+=bytes;
    previous=serial;
  }
  if (cumulative!==total) {
    throw new LotError(r.position,'紧凑整箱目录不能解释整箱标注的全部字节');
  }
  const digestAt=r.position;
  if (!r.field(SIGNATURE).equals(sha(raw.subarray(0,digestAt)))) {
    throw new LotError(digestAt,'紧凑整箱目录摘要不符');
  }
  const start=r.position;
  if (raw.length>start+total) {
    throw new LotError(start+total,'紧凑整箱尾部有未登记材料');
  }
  return {format:'SKL2',directory:raw.subarray(digestAt,digestAt+SIGNATURE).toString('hex'),
    payloadStart:start,expectedBytes:start+total,
    records:records.map(record=>({...record,offset:start+record.base}))};
}

export function openCompactLot(raw:Buffer) {
  const info=describeCompactLot(raw);
  const entries:CompactLotEntry[]=[];
  const available:CompactLotItem[]=[];
  for (const record of info.records) {
    const {offset,bytes}=record;
    const payload=raw.subarray(offset,offset+bytes);
    const actualDigest=payload.length===bytes?sha(payload).toString('hex'):null;
    const state:CompactLotEntry['state']=payload.length!==bytes?'incomplete':
      actualDigest!==record.fingerprint?'bad-payload':'complete';
    entries.push({...record,received:payload.length,state,actualDigest});
    if (state==='complete') {
      available.push({serial:record.serial,claimedLayer:record.claimedLayer,
        claimedEdition:record.claimedEdition,raw:Buffer.from(payload),
        physical:record.physical,
        ...(record.ref ? {ref:record.ref} : {}),
        ...(record.batch ? {batch:record.batch} : {})});
    }
  }
  return {...info,entries,available};
}

export type AnyLot = ReturnType<typeof openLot> & {format:'SKL1'}
  | (ReturnType<typeof openCompactLot> & {format:'SKL2'});

/** 自动识别 SKL1 旧整箱与 SKL2 紧凑整箱，返回统一的条目视图。 */
export function openAnyLot(raw:Buffer):AnyLot {
  if (raw.length>=4 && raw.subarray(0,4).equals(LOT2)) {
    return openCompactLot(raw) as AnyLot;
  }
  return {...openLot(raw),format:'SKL1' as const} as AnyLot;
}
