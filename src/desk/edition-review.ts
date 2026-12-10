import { compareEditions } from './inspection.js';
import { pickSurface,type surveySurface } from './surface.js';
import type { Assembly } from './assembly.js';
import { LAYERS } from './intake.js';

interface Checkpoint {
  room:string;
  x:number;
  y:number;
  note:string;
}

type Receipt = {
  participant:string;
  receipt:string;
  plan:Assembly;
};

function readCheckpoint(input:Checkpoint, previous:Set<string>) {
  const {room,x,y,note}=input;
  if (!/^[a-z][a-z0-9-]{0,31}$/.test(room)
    || !Number.isInteger(x) || !Number.isInteger(y) || x<0 || x>=2048 || y<0 || y>=2048
    || typeof note!=='string' || note.length>120 || previous.has(room+'/'+x+'/'+y)) {
    throw new RangeError('换版复核位置或标记无效');
  }
  previous.add(room+'/'+x+'/'+y);
  return {room,x,y,note:note.trim()};
}

type Picked = ReturnType<typeof pickSurface>;
type Visible = NonNullable<Picked['visible']>;

const samePiece=(a:Visible|undefined|null,b:Visible|undefined|null) =>
  (a?.layer??null)===(b?.layer??null) && (a?.id??null)===(b?.id??null);

function buriedAt(plan:Assembly,x:number,y:number) {
  return plan.placements
    .filter(p=>p.x<=x && x<p.x+p.width && p.y<=y && y<p.y+p.height)
    .sort((a,b)=>LAYERS.indexOf(a.layer)-LAYERS.indexOf(b.layer))
    .map(p=>({layer:p.layer,id:p.id,support:p.under,origin:p.origin}));
}

function differenceAt(a:Assembly,b:Assembly, checkpoint:Checkpoint) {
  const {x,y}=checkpoint;
  const previous=pickSurface(a,x,y).visible;
  const current=pickSurface(b,x,y).visible;
  const lowerBefore=buriedAt(a,x,y);
  const lowerAfter=buriedAt(b,x,y);
  const sameCoverage=lowerBefore.length===lowerAfter.length && lowerBefore.every((old,i)=>
    lowerAfter[i]?.layer===old.layer && lowerAfter[i]?.id===old.id && lowerAfter[i]?.support===old.support);
  const state=(!previous && !current)?'empty':!samePiece(previous,current)?'surface-changed':!sameCoverage?'underlay-changed':'kept';
  return {checkpoint,state,previous,current,lowerBefore,lowerAfter};
}

export function inspectEditionChange(a:Receipt,b:Receipt,checks:Checkpoint[]) {
  if (!Array.isArray(checks) || !checks.length || checks.length>256 || a.plan.edition===b.plan.edition) {
    throw new RangeError('需要两份不同版号及有效复检位置');
  }
  if (!a.plan.approved || !b.plan.approved) {
    throw new RangeError('旧版和新版均须有可查验的拼装结果');
  }
  const used=new Set<string>();
  const normalized=checks.map(p=>readCheckpoint(p,used)).sort((x,y)=>x.room.localeCompare(y.room,'en')||x.y-y.y||x.x-y.x);
  const positions=normalized.map(point=>differenceAt(a.plan,b.plan,point));
  const operations=compareEditions(a.plan,b.plan);
  return {
    before:{participant:a.participant,edition:a.plan.edition,receipt:a.receipt},
    after:{participant:b.participant,edition:b.plan.edition,receipt:b.receipt},
    positions,operations,affectedRooms:[...new Set(positions.filter(x=>x.state.endsWith('-changed')).map(x=>x.checkpoint.room))],
  };
}

interface CutSummary {
  layer:string;
  id:number;
  visible:number;
  origin:string;
}

export function collectVisible(inspections:ReturnType<typeof surveySurface>[]) {
  if (!Array.isArray(inspections) || !inspections.length || inspections.length>80) {
    throw new RangeError('表面抽查区域数量无效');
  }
  const revision=inspections[0]!.edition;
  const accepted:typeof inspections=[];
  const result=new Map<string,CutSummary>();
  let clear=0;
  for (const witness of inspections) {
    const area=witness.area;
    if (witness.edition!==revision) {
      throw new RangeError('不同版的表面抽查不能合计');
    }
    if (accepted.some(({area:prior})=>area.x<prior.x+prior.width && prior.x<area.x+area.width
      && area.y<prior.y+prior.height && prior.y<area.y+area.height)) {
      throw new RangeError('交叠的抽查区域不能累加');
    }
    accepted.push(witness);
    clear+=witness.bare;
    for (const actual of witness.visible) {
      const key=actual.layer+'/'+actual.id;
      const row=result.get(key)??{layer:actual.layer,id:actual.id,visible:0,origin:actual.origin};
      if (row.origin!==actual.origin) {
        throw new RangeError('同版的抽查结果采用了不同来件');
      }
      row.visible+=actual.area;
      result.set(key,row);
    }
  }
  return {edition:revision,clear,observations:[...result.values()].sort((a,b)=>a.layer.localeCompare(b.layer,'en')||a.id-b.id)};
}
