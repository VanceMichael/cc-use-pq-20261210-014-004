import { createHash } from 'node:crypto';
import { reopenReceipt } from './kit-receipt.js';
import { resolveInspections, type InspectionNote } from '../desk/reinspection.js';

const MAGIC=Buffer.from('KDX1');
const HASH=32;
const MAX_PICK=16;
const MAX_BYTES=3*1024*1024;
const MAX_NOTES=230_000;

interface ShowItem {
  station:string;
  receipt:Buffer;
  notes:InspectionNote[];
}

function hash(data:Buffer) {
  return createHash('sha256').update(data).digest();
}

function validateStation(station:string) {
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(station)) {
    throw new RangeError('展台接收点无效');
  }
  return station;
}

function inspect(item:ShowItem) {
  const opened=reopenReceipt(item.receipt);
  const view=resolveInspections(opened.intake,opened.plan,opened.outcome,item.notes);
  return {station:validateStation(item.station),edition:opened.plan.edition,receipt:opened.receipt,view};
}

function lengths(a:number,b:number) {
  const bytes=Buffer.alloc(8);
  bytes.writeUInt32LE(a,0);
  bytes.writeUInt32LE(b,4);
  return bytes;
}

export function exportShow(items:ShowItem[]) {
  if (!Array.isArray(items) || !items.length || items.length>MAX_PICK) {
    throw new RangeError('展台交接件数量超出范围');
  }
  const rows=items.map(item=>({item,inspection:inspect(item)})).sort((a,b)=>
    a.item.station.localeCompare(b.item.station,'en') || a.inspection.edition-b.inspection.edition);
  const buffers:Buffer[]=[MAGIC,Buffer.from([rows.length])];
  let total=5;
  let last='';
  for (const {item,inspection} of rows) {
    if (!inspection.view.canDisplay) {
      throw new RangeError('所选展台的试贴未达到展示资格：'+item.station);
    }
    const key=item.station+'/'+inspection.edition;
    if (last===key) {
      throw new RangeError('同一展台版号只能登记一次');
    }
    last=key;
    const identity=Buffer.from(item.station,'ascii');
    const notes=Buffer.from(JSON.stringify({notes:item.notes,digest:inspection.view.digest}));
    if (notes.length>MAX_NOTES) {
      throw new RangeError('复检说明超出展台交接预算');
    }
    const header=Buffer.concat([Buffer.from([identity.length]),identity,lengths(item.receipt.length,notes.length),
      hash(item.receipt),hash(notes)]);
    total+=header.length+item.receipt.length+notes.length;
    if (total>MAX_BYTES-HASH) {
      throw new RangeError('展台交接件过大');
    }
    buffers.push(header,item.receipt,notes);
  }
  const body=Buffer.concat(buffers);
  return Buffer.concat([body,hash(body)]);
}

export function openShow(raw:Buffer, station?:string) {
  if (station!==undefined) {
    validateStation(station);
  }
  if (raw.length>MAX_BYTES || raw.length<=5+HASH) {
    throw new RangeError('展台交接件长度不符');
  }
  const body=raw.subarray(0,-HASH);
  if (!hash(body).equals(raw.subarray(-HASH))) {
    throw new RangeError('展台交接件摘要不符');
  }
  if (!body.subarray(0,4).equals(MAGIC)) {
    throw new RangeError('展台交接件格式不明');
  }
  let offset=4;
  const read=(size:number)=>{
    if (size<0 || size>body.length-offset) {
      throw new RangeError('展台交接件截断于字节 '+offset);
    }
    const at=offset;
    offset+=size;
    return body.subarray(at,offset);
  };
  const count=read(1)[0]!;
  if (!count || count>MAX_PICK) {
    throw new RangeError('展台交接件条数无效');
  }
  const rows=[];
  let previousStation='';
  let previousEdition=0;
  for (let i=0;i<count;i++) {
    const width=read(1)[0]!;
    if (width>32) {
      throw new RangeError('包内展台标记超出范围');
    }
    const name=validateStation(read(width).toString('latin1'));
    const sizes=read(8);
    const receiptDigest=read(HASH);
    const notesDigest=read(HASH);
    const receipt=read(sizes.readUInt32LE(0));
    const notes=read(sizes.readUInt32LE(4));
    if (notes.length>MAX_NOTES || !hash(receipt).equals(receiptDigest) || !hash(notes).equals(notesDigest)) {
      throw new RangeError('展台原件或复检说明不完整');
    }
    const saved=JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(notes));
    const item=inspect({station:name,receipt,notes:saved.notes});
    const ordered=previousStation.localeCompare(name,'en');
    if (ordered>0 || ordered===0 && previousEdition>=item.edition) {
      throw new RangeError('交接展台及版号没有唯一的排序');
    }
    if (!item.view.canDisplay || item.view.digest!==saved.digest) {
      throw new RangeError('回读的复检结论与展台交接件不符');
    }
    previousStation=name;
    previousEdition=item.edition;
    if (!station || station===name) {
      rows.push(item);
    }
  }
  if (offset!==body.length) {
    throw new RangeError('交接件尾部有未登记资料');
  }
  return {fingerprint:hash(raw).toString('hex'),stations:rows};
}
