import { createHash } from 'node:crypto';
import { assemblyPlan, readBoard, type Board } from '../desk/assembly.js';
import { acceptDeliveries, LAYERS, MAX_DELIVERIES, MAX_SOURCE_BYTES, type Envelope } from '../desk/intake.js';
import { verifyTryout, type Tryout } from '../desk/trials.js';

const MAGIC = Buffer.from('KRC1');
const HASH = 32;
const MAX_METADATA = 180 * 1024;
const MAX_RECEIPT = MAX_SOURCE_BYTES + MAX_METADATA + MAX_DELIVERIES * 80 + 128;

class Reader {
  private offset = 0;
  constructor(private readonly data: Buffer) {}

  take(length: number) {
    if (!Number.isInteger(length) || length < 0 || length > this.data.length - this.offset) {
      throw new RangeError('凭据在字节 ' + this.offset + ' 处截断');
    }
    const range = this.data.subarray(this.offset,this.offset+length);
    this.offset += length;
    return range;
  }

  small() {
    return this.take(1)[0]!;
  }

  short() {
    return this.take(2).readUInt16LE();
  }

  word() {
    return this.take(4).readUInt32LE();
  }

  end() {
    if (this.offset !== this.data.length) {
      throw new RangeError('凭据包含未登记的材料');
    }
  }
}

function numberBuffer(number: number, width: 2 | 4) {
  const raw = Buffer.alloc(width);
  raw.writeUIntLE(number,0,width);
  return raw;
}

function digest(buffer: Buffer) {
  return createHash('sha256').update(buffer).digest();
}

function encodeDocument(value: unknown) {
  const raw = Buffer.from(JSON.stringify(value));
  if (raw.length > MAX_METADATA) {
    throw new RangeError('展台核验说明超出归档范围');
  }
  return raw;
}

function decodeDocument(raw: Buffer) {
  return JSON.parse(new TextDecoder('utf-8',{fatal:true}).decode(raw));
}

function bookedEnvelope(row: Envelope) {
  const label = Buffer.from(row.serial,'ascii');
  const layer = LAYERS.indexOf(row.claimedLayer);
  return Buffer.concat([Buffer.from([label.length,layer]),numberBuffer(row.claimedEdition,2),
    numberBuffer(row.raw.length,4),digest(row.raw),label,row.raw]);
}

function compareInputs(a: Envelope, b: Envelope) {
  return a.serial.localeCompare(b.serial,'en') || a.claimedLayer.localeCompare(b.claimedLayer,'en')
    || a.claimedEdition-b.claimedEdition || Buffer.compare(a.raw,b.raw);
}

export function review(board: Board, inputs: Envelope[], participant: string, actions: Tryout[]) {
  const canonical = readBoard(board);
  const intake = acceptDeliveries(inputs, canonical.edition);
  const plan = assemblyPlan(intake,canonical);
  return {board:canonical, intake, plan, outcome:verifyTryout(plan,participant,actions)};
}

export function issueReceipt(board: Board, inputs: Envelope[], participant: string, actions: Tryout[]) {
  const verdict = review(board,inputs,participant,actions);
  if (!verdict.outcome.confirmed) {
    throw new RangeError('未通过试贴与逐件复检，不能签发完整凭据');
  }
  const meta = encodeDocument({board:verdict.board,participant,actions:verdict.outcome.accepted,
    determination:verdict.outcome.fingerprint});
  const parts = [...inputs].sort(compareInputs).map(bookedEnvelope);
  const body = Buffer.concat([MAGIC,numberBuffer(meta.length,4),meta,numberBuffer(parts.length,2),...parts]);
  if (body.length + HASH > MAX_RECEIPT) {
    throw new RangeError('凭据过大');
  }
  return Buffer.concat([body,digest(body)]);
}

function readInputs(r: Reader) {
  const result: Envelope[] = [];
  const count = r.short();
  if (count < 1 || count > MAX_DELIVERIES) {
    throw new RangeError('包内层来件数量无效');
  }
  let remaining = MAX_SOURCE_BYTES;
  for (let i=0;i<count;i++) {
    const labelSize = r.small();
    const layer = LAYERS[r.small()];
    const edition = r.short();
    const size = r.word();
    if (!layer || !labelSize || labelSize>32 || size>remaining) {
      throw new RangeError('包内层来自不支持的版式或超过范围');
    }
    remaining -= size;
    const signature = r.take(HASH);
    const label = new TextDecoder('utf-8',{fatal:true}).decode(r.take(labelSize));
    const raw = Buffer.from(r.take(size));
    if (!digest(raw).equals(signature)) {
      throw new RangeError('包内层原件摘要不符');
    }
    const envelope = {serial:label,claimedLayer:layer,claimedEdition:edition,raw};
    if (result.length && compareInputs(result.at(-1)!,envelope)>0) {
      throw new RangeError('包内层原件顺序无效');
    }
    result.push(envelope);
  }
  return result;
}

export function reopenReceipt(file: Buffer) {
  if (file.length < MAGIC.length+HASH || file.length > MAX_RECEIPT) {
    throw new RangeError('凭据字节数超出允许范围');
  }
  const content = file.subarray(0,-HASH);
  if (!digest(content).equals(file.subarray(-HASH))) {
    throw new RangeError('凭据整体摘要不匹配');
  }
  const r = new Reader(content);
  if (!r.take(MAGIC.length).equals(MAGIC)) {
    throw new RangeError('凭据类型不受支持');
  }
  const size = r.word();
  if (size > MAX_METADATA) {
    throw new RangeError('包内核验说明超出限制');
  }
  const document = decodeDocument(r.take(size));
  const sources = readInputs(r);
  r.end();
  const verdict = review(document.board,sources,document.participant,document.actions);
  if (!verdict.outcome.confirmed || verdict.outcome.fingerprint !== document.determination) {
    throw new RangeError('复算结论与签发记录不一致');
  }
  return {...verdict, sources, participant:document.participant, receipt:digest(file).toString('hex')};
}
