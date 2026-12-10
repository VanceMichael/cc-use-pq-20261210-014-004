import { LAYERS,type Intake,type Layer } from './intake.js';
import type { Assembly } from './assembly.js';
import type { Outcome } from './trials.js';

interface Rework {
  layer:Layer;
  origin:string|null;
  part:number;
  issue:string;
  related: {part:number;layer:Layer}[];
}

function parentReason(layer:Layer, part:number, plan:Assembly) {
  const index=LAYERS.indexOf(layer);
  if (index===0) {
    return null;
  }
  const warning=plan.rejected.find(r=>r.layer===layer && r.id===part);
  if (!warning || warning.reason!=='support-missing' || !warning.other) {
    return null;
  }
  return {part:warning.other,layer:LAYERS[index-1]!};
}

export function reworkList(intake:Intake, plan:Assembly, trial:Outcome) {
  if (intake.edition!==plan.edition) {
    throw new RangeError('无法合并两个版次的重查记录');
  }
  const result:Rework[]=[];
  for (const rejection of plan.rejected) {
    const related=[];
    for (let parent=parentReason(rejection.layer,rejection.id,plan);parent;
      parent=parentReason(parent.layer,parent.part,plan)) {
      related.push(parent);
    }
    result.push({layer:rejection.layer,part:rejection.id,origin:intake.selected[rejection.layer]?.fingerprint??null,
      issue:rejection.reason,related});
  }
  for (const row of trial.waiting) {
    result.push({layer:row.layer,part:row.piece,origin:intake.selected[row.layer]?.fingerprint??null,
      issue:row.wanted==='place'?'trial-unplaced':'trial-not-reviewed',related:[]});
  }
  const accepted=new Set(trial.accepted.map(x=>x.index));
  return {edition:plan.edition,parts:result,layers:intake.issues,
    refused:trial.refused.filter(x=>!accepted.has(x.index))};
}
