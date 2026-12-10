import { overlaps, type Assembly } from './assembly.js';
import { LAYERS, type Envelope, type Intake, type Layer } from './intake.js';
import type { Piece } from '../sheet.js';
import { createHash } from 'node:crypto';

type Rectangle = Pick<Piece,'x'|'y'|'width'|'height'>;

export function sceneOf(assembly: Assembly, area: Rectangle) {
  const {x,y,width,height} = area;
  if ([x,y,width,height].some(n => !Number.isInteger(n) || Math.abs(n)>2048) || width<1 || height<1) {
    throw new RangeError('查验矩形无效');
  }
  const covered = assembly.placements.filter(p => overlaps(p,{id:1,under:0,...area}));
  return covered.map(piece => ({
    layer: piece.layer, id: piece.id, support: piece.under, origin: piece.origin,
    window: {x:Math.max(piece.x,x),y:Math.max(piece.y,y),
      width:Math.min(piece.x+piece.width,x+width)-Math.max(piece.x,x),
      height:Math.min(piece.y+piece.height,y+height)-Math.max(piece.y,y)},
  }));
}

export function attendance(intake: Intake, plan: Assembly) {
  if (intake.edition!==plan.edition) {
    throw new RangeError('清点与试贴方案不属于同一个版号');
  }
  return {
    edition: intake.edition,
    status: plan.approved ? 'ready' : 'held',
    repeatCount: intake.repeats,
    layers: LAYERS.map(layer => {
      const record = intake.selected[layer];
      return {layer,arrival:record?.serial ?? null, fingerprint:record?.fingerprint ?? null,
        fitted:plan.placements.filter(x=>x.layer===layer).map(x=>x.id),
        held:plan.rejected.filter(x=>x.layer===layer),
        issues:intake.issues.filter(x=>x.claimedLayer===layer)};
    }),
    unselectedEditions:intake.oldEditions,
  };
}

export function compareEditions(first: Assembly, second: Assembly) {
  if (first.edition===second.edition) {
    throw new RangeError('需要两份不同版号的拼装方案');
  }
  const before = new Map(first.placements.map(x=>[x.layer+'/'+x.id,x]));
  const after = new Map(second.placements.map(x=>[x.layer+'/'+x.id,x]));
  const keys = [...new Set([...before.keys(),...after.keys()])].sort();
  return keys.flatMap(key => {
    const prev = before.get(key);
    const now = after.get(key);
    if (!prev || !now) {
      const item = prev ?? now!;
      return [{layer:item.layer,id:item.id,kind: prev?'removed':'added',before:prev??null,after:now??null}];
    }
    const geometry = ['x','y','width','height','under'] as const;
    if (geometry.some(field=>prev[field]!==now[field])) {
      return [{layer:now.layer,id:now.id,kind:'changed',before:prev,after:now}];
    }
    return [];
  });
}

export function sourceLocations(inputs: readonly Envelope[], layer: Layer, fingerprint: string) {
  if (!LAYERS.includes(layer) || !/^[0-9a-f]{64}$/.test(fingerprint)) {
    throw new RangeError('查验原件参数不完整');
  }
  return inputs.filter(row=>row.claimedLayer===layer
    && createHash('sha256').update(row.raw).digest('hex')===fingerprint)
    .map(row=>({serial:row.serial,edition:row.claimedEdition,length:row.raw.length}))
    .sort((a,b)=>a.serial.localeCompare(b.serial,'en') || a.edition-b.edition);
}
