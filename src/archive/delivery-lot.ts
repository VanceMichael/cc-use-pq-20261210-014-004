import { createHash } from 'node:crypto';
import { LAYERS, MAX_DELIVERIES, MAX_SOURCE_BYTES, type Envelope } from '../desk/intake.js';

const LOT = Buffer.from('SKL1');
const SIGNATURE = 32;
const MAX_SERIAL = 32;
const MAX_HEADER = 9 + MAX_DELIVERIES * (40 + MAX_SERIAL);
export const MAX_LOT = MAX_HEADER + SIGNATURE + MAX_SOURCE_BYTES;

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

export function openLot(raw:Buffer) {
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
