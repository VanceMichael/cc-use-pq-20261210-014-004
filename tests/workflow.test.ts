import assert from 'node:assert/strict';
import test from 'node:test';
import {mkdtemp, readFile, rm, writeFile} from 'node:fs/promises';
import {join} from 'node:path';
import {tmpdir} from 'node:os';
import {openSheet,packSheet} from '../src/sheet.js';
import {acceptDeliveries} from '../src/desk/intake.js';
import {assemblyPlan,readBoard} from '../src/desk/assembly.js';
import {verifyTryout} from '../src/desk/trials.js';
import {attendance,compareEditions,sceneOf,sourceLocations} from '../src/desk/inspection.js';
import {issueReceipt,reopenReceipt,review} from '../src/archive/kit-receipt.js';
import {dispatch} from '../src/main.js';
import {board,changed,damaged,logFor,materials} from './material.js';

test('按工作台指定的部件与下层支撑顺序拼装，并回查真实来件',()=>{
  const inputs=materials();
  const check=review(board,inputs,'tester',logFor(inputs));
  assert.equal(check.plan.approved,true);
  assert.equal(check.outcome.confirmed,true);
  assert.deepEqual(check.plan.placements.map(x=>[x.layer,x.id,x.under]),[['A',1,0],['A',2,0],['B',11,1],['C',21,11]]);
  assert.equal(check.outcome.accepted.length,8);
  assert.equal(check.outcome.refused.length,0);
  assert.equal(check.outcome.waiting.length,0);
  assert.deepEqual(attendance(check.intake,check.plan).layers.map(x=>x.arrival),['base','scenery','front']);
  const proof=sourceLocations(inputs,'B',check.plan.placements[2]!.origin);
  assert.deepEqual(proof,[{serial:'scenery',edition:4,length:inputs[1]!.raw.length}]);
});

test('隐藏下层损伤不会让上面的部件成为可贴状态',()=>{
  const [base,middle,front]=materials();
  const check=acceptDeliveries([base!,damaged(middle!),front!],4);
  assert.deepEqual(check.absent,['B']);
  assert.deepEqual(check.issues.map(x=>[x.claimedLayer,x.code]),[['B','damaged']]);
  const plan=assemblyPlan(check,board);
  assert.equal(plan.approved,false);
  assert.deepEqual(plan.placements.map(x=>x.id),[1,2]);
  assert.deepEqual(plan.rejected.map(x=>x.reason),['missing-piece','support-missing']);
  assert.equal(attendance(check,plan).status,'held');
  assert.throws(()=>issueReceipt(board,[base!,damaged(middle!),front!],'tester',[]),/不能签发/);
});

test('收件号冲突、重传与不同收件号的同一材料有不同记录',()=>{
  const [base,middle,front]=materials();
  const repeated=acceptDeliveries([base!,base!,middle!,{...middle!,serial:'mirror'},front!],4);
  assert.equal(repeated.repeats,2);
  assert.equal(repeated.selected.B?.serial,'mirror');
  assert.deepEqual(repeated.issues,[]);
  const a=[base!,middle!,changed(middle!,9),front!];
  const conflict=acceptDeliveries(a,4);
  assert.deepEqual(conflict.absent,['B']);
  assert.deepEqual(conflict.issues.map(x=>x.code),['same-serial-conflict','same-serial-conflict']);
  assert.deepEqual(acceptDeliveries([...a].reverse(),4),conflict);
  const editions=acceptDeliveries([base!,middle!,changed({...middle!,serial:'third'},9),front!],4);
  assert.deepEqual(editions.issues.map(x=>x.code),['edition-conflict','edition-conflict']);
});

test('对凭条版号不符的来件报错，并单列正常旧版原件',()=>{
  const inputs=materials();
  const foreign=materials(5);
  const report=acceptDeliveries([...inputs,{...foreign[0]!,serial:'different-epoch'},
    {...foreign[1]!,serial:'false-claim',claimedEdition:4}],4);
  assert.deepEqual(report.oldEditions.map(x=>x.serial),['different-epoch']);
  assert.deepEqual(report.issues.map(x=>[x.serial,x.code]),[['false-claim','claim-mismatch']]);
  assert.equal(assemblyPlan(report,board).approved,true);
  assert.throws(()=>readBoard({...board,required:{...board.required,A:[1,1]}}),/指定部件/);
  assert.throws(()=>assemblyPlan(report,{...board,edition:5}),/版号不一致/);
});

test('同层碰撞、跨层错支撑和越界保持不同原因',()=>{
  const inputs=materials();
  const base=openSheet(inputs[0]!.raw);
  base.pieces[1]!.x=4;
  inputs[0]!.raw=packSheet(base);
  const problem=assemblyPlan(acceptDeliveries(inputs,4),board);
  assert.deepEqual(problem.rejected.map(x=>x.reason),['same-layer-overlap','same-layer-overlap','support-missing','support-missing']);
  const [first,middle,last]=materials();
  const outside=assemblyPlan(acceptDeliveries([first!,changed(middle!,49),last!],4),board);
  assert.deepEqual(outside.rejected.map(x=>x.reason),['outside-board','support-missing']);
  const other=openSheet(last!.raw);
  other.pieces[0]!.under=2;
  const wrong=assemblyPlan(acceptDeliveries([first!,middle!,{...last!,raw:packSheet(other)}],4),board);
  assert.deepEqual(wrong.rejected,[{layer:'C',id:21,reason:'wrong-support',other:2}]);
  const disjoint=assemblyPlan(acceptDeliveries([first!,changed(middle!,25),last!],4),board);
  assert.deepEqual(disjoint.rejected.map(x=>x.reason),['support-disjoint','support-missing']);
});

test('试贴必须采用选中来件，先有支撑再放上层，支撑不能提前撤掉',()=>{
  const inputs=materials();
  const plan=assemblyPlan(acceptDeliveries(inputs,4),board);
  const normal=logFor(inputs);
  const top=normal.find(x=>x.layer==='C')!;
  const base=normal[0]!;
  const operations=[top,{...base,participant:'other'},...normal,
    {...base,kind:'remove' as const},{...top,fingerprint:'0'.repeat(64)}].map((x,i)=>({...x,index:i+1}));
  const result=verifyTryout(plan,'tester',operations);
  assert.deepEqual(result.refused.map(x=>x.reason),['support-not-placed','different-participant','piece-still-supporting','wrong-copy']);
  assert.equal(result.waiting.length,0);
  assert.equal(result.confirmed,false);
  assert.throws(()=>verifyTryout(plan,'tester',[base,base]),/次序不符/);
});

test('撤去最顶层后，重新贴上仍需复检',()=>{
  const inputs=materials();
  const whole=logFor(inputs);
  const plan=assemblyPlan(acceptDeliveries(inputs,4),board);
  const focus=whole.at(-1)!;
  const testlog=[...whole,{...focus,kind:'remove' as const,index:9},{...focus,kind:'place' as const,index:10}];
  assert.deepEqual(verifyTryout(plan,'tester',testlog).waiting,[{layer:'C',piece:21,wanted:'review'}]);
  assert.equal(verifyTryout(plan,'tester',[...testlog,{...focus,index:11}]).confirmed,true);
});

test('小区域查询保留相交层的坐标和来源，换版时说明变动部件',()=>{
  const first=materials();
  const base=assemblyPlan(acceptDeliveries(first,4),board);
  const seen=sceneOf(base,{x:12,y:10,width:10,height:5});
  assert.deepEqual(seen.map(x=>[x.layer,x.id,x.window.width]),[['A',1,2],['A',2,4],['B',11,10],['C',21,4]]);
  const next=materials(5);
  next[1]=changed(next[1]!,9);
  const fresh=assemblyPlan(acceptDeliveries(next,5),{...board,edition:5});
  assert.deepEqual(compareEditions(base,fresh).map(x=>[x.layer,x.id,x.kind]),[['B',11,'changed']]);
  assert.throws(()=>sceneOf(base,{x:0,y:0,width:0,height:5}),/矩形无效/);
});

test('签发件可独立复算，来件顺序和余量限制可验证',()=>{
  const inputs=materials();
  const operations=logFor(inputs);
  const proof=issueReceipt(board,inputs,'tester',operations);
  assert.deepEqual(issueReceipt(board,[...inputs].reverse(),'tester',operations),proof);
  const opened=reopenReceipt(proof);
  assert.equal(opened.outcome.confirmed,true);
  assert.equal(opened.plan.placements[2]?.origin,opened.intake.selected.B?.fingerprint);
  assert.throws(()=>reopenReceipt(proof.subarray(0,-1)),/整体摘要/);
  assert.throws(()=>reopenReceipt(Buffer.concat([proof,Buffer.from('x')])),/整体摘要/);
  assert.throws(()=>issueReceipt(board,Array(97).fill(inputs[0]),'tester',[]),/到件超过/);
});

test('正式入口写出凭据后可脱离输入目录核验',async()=>{
  const dir=await mkdtemp(join(tmpdir(),'kit-test-'));
  try {
    const paths=materials().map(x=>({...x,file:join(dir,x.serial+'.skt')}));
    await Promise.all(paths.map(x=>writeFile(x.file,x.raw)));
    const names={board:join(dir,'board'),arrivals:join(dir,'arrivals'),actions:join(dir,'actions'),proof:join(dir,'proof')};
    await writeFile(names.board,JSON.stringify(board));
    await writeFile(names.arrivals,JSON.stringify(paths.map(({raw:_raw,...x})=>x)));
    await writeFile(names.actions,JSON.stringify(logFor(materials())));
    await dispatch('issue',[names.board,names.arrivals,'tester',names.actions,names.proof]);
    const sealed=await readFile(names.proof);
    await Promise.all(paths.map(x=>rm(x.file)));
    const report=reopenReceipt(sealed);
    assert.equal(report.plan.approved,true);
    assert.equal(report.outcome.confirmed,true);
    assert.deepEqual(await dispatch('area',[names.proof,'18','10','5','4']),sceneOf(report.plan,{x:18,y:10,width:5,height:4}));
  } finally {
    await rm(dir,{recursive:true,force:true});
  }
});
