import { packSheet,openSheet } from '../src/sheet.js';
import { acceptDeliveries, type Envelope } from '../src/desk/intake.js';
import { assemblyPlan, type Board } from '../src/desk/assembly.js';
import type { Tryout } from '../src/desk/trials.js';

export const board: Board = {edition:4,width:50,height:40,required:{A:[1,2],B:[11],C:[21]}};

export function materials(edition=4):Envelope[] {
  return [
    {serial:'base',claimedLayer:'A',claimedEdition:edition,raw:packSheet({edition,layer:'A',pieces:[
      {id:1,x:0,y:2,width:14,height:20,under:0},
      {id:2,x:18,y:2,width:15,height:19,under:0},
    ]})},
    {serial:'scenery',claimedLayer:'B',claimedEdition:edition,raw:packSheet({edition,layer:'B',pieces:[
      {id:11,x:8,y:6,width:15,height:12,under:1},
    ]})},
    {serial:'front',claimedLayer:'C',claimedEdition:edition,raw:packSheet({edition,layer:'C',pieces:[
      {id:21,x:18,y:9,width:6,height:8,under:11},
    ]})},
  ];
}

export function logFor(inputs:Envelope[], current:Board = board, participant='tester'):Tryout[] {
  const plan=assemblyPlan(acceptDeliveries(inputs,current.edition),current);
  const result:Tryout[]=[];
  for(const place of plan.placements) {
    const common={participant,layer:place.layer,piece:place.id,fingerprint:place.origin};
    result.push({...common,kind:'place',index:result.length+1});
    result.push({...common,kind:'review',index:result.length+1});
  }
  return result;
}

export function changed(envelope:Envelope, move:number) {
  const sheet=openSheet(envelope.raw);
  sheet.pieces[0]!.x=move;
  return {...envelope,raw:packSheet(sheet)};
}

export function damaged(envelope:Envelope) {
  const raw=Buffer.from(envelope.raw);
  raw[12]^=0x10;
  return {...envelope,raw};
}
