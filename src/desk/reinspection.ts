import { createHash } from 'node:crypto';
import type { Assembly } from './assembly.js';
import type { Intake, Layer } from './intake.js';
import type { Outcome, Tryout } from './trials.js';
import { LAYERS } from './intake.js';

export interface InspectionNote {
  id:string;
  piece:number;
  layer:Layer;
  lotFingerprint:string;
  inspector:string;
  observation:'accept' | 'hold';
  comment:string;
  checkedIndex:number;
}

export interface ReviewGroup {
  layer:Layer;
  piece:number;
  status:'held'|'unvisited'|'cleared';
  inspection:string|null;
  problems:string[];
}

const maxNotes=840;

function slug(value:string, description:string) {
  if (!/^[a-z][a-z0-9-]{0,47}$/.test(value)) {
    throw new RangeError('复检'+description+'无法识别');
  }
  return value;
}

function readNote(note:InspectionNote):InspectionNote {
  const {id,piece,layer,lotFingerprint,inspector,observation,checkedIndex,comment}=note;
  slug(id,'单号');
  slug(inspector,'人员');
  if (!Number.isInteger(piece) || piece<1 || piece>65535 || !LAYERS.includes(layer)
      || !Number.isInteger(checkedIndex) || checkedIndex<1 || checkedIndex>1_000_000
      || !/^[a-f0-9]{64}$/.test(lotFingerprint)) {
    throw new RangeError('复检单无法关联试贴材料');
  }
  if (!['accept','hold'].includes(observation)
      || typeof comment!=='string' || comment.length>250
      || (observation==='hold' && !comment.trim())) {
    throw new RangeError('需要有效的复检结论和扣留说明');
  }
  return {id,piece,layer,lotFingerprint,inspector,observation,checkedIndex,comment:comment.trim()};
}

function key(layer:Layer,piece:number) {
  return layer+'/'+piece;
}

function byNote(first:InspectionNote,second:InspectionNote) {
  return first.checkedIndex-second.checkedIndex || first.id.localeCompare(second.id,'en');
}

function matchNotes(plan:Assembly, outcome: Pick<Outcome,'accepted'>, rawNotes:InspectionNote[]) {
  if (!Array.isArray(rawNotes) || rawNotes.length>maxNotes) {
    throw new RangeError('复检单数量超过范围');
  }
  const ids=new Set<string>();
  const problems: {id:string;reason:string}[]=[];
  const usable=new Map<string,InspectionNote[]>();
  const log=new Map(outcome.accepted.map(entry=>[entry.index,entry]));
  const present=new Map(plan.placements.map(entry=>[key(entry.layer,entry.id),entry]));
  const unique=rawNotes.map(readNote).sort(byNote);
  for (const note of unique) {
    if (ids.has(note.id)) {
      throw new RangeError('重复的复检单编号');
    }
    ids.add(note.id);
    const label=key(note.layer,note.piece);
    const piece=present.get(label);
    const check=log.get(note.checkedIndex);
    if (!piece || !check || check.layer!==note.layer || check.piece!==note.piece
        || check.kind!=='review' || note.lotFingerprint!==piece.origin
        || check.fingerprint!==note.lotFingerprint) {
      problems.push({id:note.id,reason:'不属于本轮已确认的部件复检动作'});
    } else if (check.participant===note.inspector) {
      problems.push({id:note.id,reason:'试贴员不能批准自己的复检单'});
    } else {
      const group=usable.get(label)??[];
      group.push(note);
      usable.set(label,group);
    }
  }
  return {problems,usable};
}

function lastTouches(outcome: Pick<Outcome,'accepted'>) {
  const seen=new Map<string,Tryout>();
  for (const entry of outcome.accepted) {
    seen.set(key(entry.layer,entry.piece),entry);
  }
  return seen;
}

function resolveGroup(notes:InspectionNote[], checked:Tryout|undefined) {
  if (!checked || checked.kind!=='review') {
    return {state:'unvisited' as const,id:null,problems:['试贴未完成最终复检']};
  }
  const current=notes.filter(note=>note.checkedIndex===checked.index);
  if (!current.length) {
    return {state:'unvisited' as const,id:null,problems:['最近一次试贴后缺独立复检']};
  }
  const rejected=current.filter(note=>note.observation==='hold');
  if (rejected.length) {
    return {state:'held' as const,id:rejected[0]!.id,problems:rejected.map(note=>note.comment)};
  }
  return {state:'cleared' as const,id:current[0]!.id,problems:[]};
}

export function resolveInspections(intake: {edition:number; selected?: Intake['selected']}, plan: Assembly, outcome: Pick<Outcome,'accepted'|'confirmed'>, notes: InspectionNote[]) {
  if (intake.edition!==plan.edition) {
    throw new RangeError('不能合并不同版的清点与试贴结果');
  }
  const {usable,problems}=matchNotes(plan,outcome,notes);
  const recent=lastTouches(outcome);
  const rows: ReviewGroup[]=[];
  let heldOutside = 0;
  for (const piece of plan.placements) {
    const label=key(piece.layer,piece.id);
    const result=resolveGroup(usable.get(label)??[],recent.get(label));
    rows.push({layer:piece.layer,piece:piece.id,status:result.state,inspection:result.id,problems:result.problems});
  }
  for (const row of plan.rejected) {
    heldOutside++;
    rows.push({layer:row.layer,piece:row.id,status:'held',inspection:null,problems:[row.reason]});
  }
  rows.sort((a,b)=>a.layer.localeCompare(b.layer,'en')||a.piece-b.piece);
  const summary=LAYERS.map(layer=>{
    const entries=rows.filter(row=>row.layer===layer);
    return {layer,cleared:entries.filter(x=>x.status==='cleared').length,
      pending:entries.filter(x=>x.status==='unvisited').length,held:entries.filter(x=>x.status==='held').length,
      selected:intake.selected?.[layer]?.fingerprint??null};
  });
  const body={edition:plan.edition,canDisplay:outcome.confirmed && rows.every(x=>x.status==='cleared'),
    rows,summary,discardedNotes:problems,heldOutside};
  return {...body,digest:createHash('sha256').update(JSON.stringify(body)).digest('hex')};
}
