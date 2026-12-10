import assert from 'node:assert/strict';
import test from 'node:test';
import { createHash } from 'node:crypto';
import { describeLot,openLot,packLot,LotError } from '../src/archive/delivery-lot.js';
import { issueReceipt,reopenReceipt,review } from '../src/archive/kit-receipt.js';
import { exportShow,openShow } from '../src/archive/show-copy.js';
import { inspectEditionChange,collectVisible } from '../src/desk/edition-review.js';
import { resolveInspections,type InspectionNote } from '../src/desk/reinspection.js';
import { reworkList } from '../src/desk/diagnostics.js';
import { surveySurface,pickSurface } from '../src/desk/surface.js';
import { acceptDeliveries } from '../src/desk/intake.js';
import { board,changed,damaged,logFor,materials } from './material.js';

const build = (edition=4) => {
  const sources=materials(edition);
  const panel={...board,edition};
  const operations=logFor(sources,panel);
  const result=review(panel,sources,'tester',operations);
  const proof=issueReceipt(panel,sources,'tester',operations);
  return {sources,panel,operations,result,proof};
};

function notebook(operations:ReturnType<typeof logFor>) {
  return operations.flatMap((row):InspectionNote[] => row.kind==='review'? [{
    id:'check-'+row.index,
    piece:row.piece,
    layer:row.layer,
    lotFingerprint:row.fingerprint,
    inspector:'staff',
    observation:'accept',
    comment:'',
    checkedIndex:row.index,
  }]:[]);
}

function digest(bytes:Buffer) {
  return createHash('sha256').update(bytes).digest();
}

test('出货箱有可验证的目录，内容顺序遵循收件号',()=>{
  const {sources}=build();
  const ticket=packLot(sources);
  const preview=describeLot(ticket);
  assert.equal(preview.expectedBytes,ticket.length);
  assert.deepEqual(preview.records.map(x=>x.serial),['base','front','scenery']);
  assert.equal(preview.records[0]?.offset,preview.payloadStart);
  const tail=preview.records.at(-1)!;
  assert.equal(tail.offset+tail.bytes,ticket.length);
  assert.deepEqual(packLot([...sources].reverse()),ticket);
  for (const entry of preview.records) {
    const original=sources.find(x=>x.serial===entry.serial)!;
    assert.equal(entry.fingerprint,digest(original.raw).toString('hex'));
  }
});

test('目录完整时可区分完整件、坏件和没有收全的尾件',()=>{
  const {sources}=build();
  const untouched=packLot(sources);
  const preview=describeLot(untouched);
  const edited=Buffer.from(untouched);
  edited[preview.records[1]!.offset+2]^=1;
  const checked=openLot(edited.subarray(0,-9));
  assert.equal(checked.payloadStart,preview.payloadStart);
  assert.deepEqual(checked.entries.map(x=>[x.serial,x.state]),[
    ['base','complete'],['front','bad-payload'],['scenery','incomplete'],
  ]);
  assert.equal(checked.entries.at(-1)?.received,preview.records.at(-1)!.bytes-9);
  assert.deepEqual(checked.available,[sources[0]!]);
  assert.deepEqual(acceptDeliveries(checked.available,4).absent,['B','C']);
});

test('无法确认整箱目录时，无权提取任何来件',()=>{
  const {sources}=build();
  const wire=packLot(sources);
  const header=describeLot(wire);
  const changed=Buffer.from(wire);
  changed[header.payloadStart-5]^=1;
  assert.throws(()=>openLot(changed),(error:unknown)=>{
    assert.ok(error instanceof LotError);
    assert.equal(error.offset,header.payloadStart-32);
    assert.match(error.message,/摘要/);
    return true;
  });
  assert.throws(()=>openLot(wire.subarray(0,header.payloadStart-3)),/目录未收全/);
  assert.throws(()=>openLot(Buffer.concat([wire,Buffer.from([0])])),/尾部/);
  assert.throws(()=>packLot([...sources,sources[0]!]),/重复收件/);
  assert.throws(()=>packLot([{...sources[0]!,raw:Buffer.alloc(0)}]),/内容无效/);
});

test('表面抽查按最上层计面积，保留对应的来件和下一层',()=>{
  const {result}=build();
  const area={x:10,y:10,width:12,height:5};
  const sight=surveySurface(result.plan,area);
  const sum=sight.visible.reduce((acc,row)=>acc+row.area,0);
  assert.equal(sum+sight.bare,60);
  assert.deepEqual(sight.visible.map(row=>[row.layer,row.id,row.area]),[['B',11,40],['C',21,20]]);
  const chosen=pickSurface(result.plan,18,10);
  assert.equal(chosen.visible?.id,21);
  assert.equal(chosen.visible?.origin,result.intake.selected.C!.fingerprint);
  assert.deepEqual(chosen.under.map(x=>x.id),[2,11]);
  assert.equal(pickSurface(result.plan,49,39).visible,null);
  assert.throws(()=>pickSurface(result.plan,2048,2047),/区域不合法/);
});

test('面积归并仅允许同版独立区域，损坏下层改变上层可见结论',()=>{
  const {result,sources}=build();
  const first=surveySurface(result.plan,{x:10,y:10,width:8,height:4});
  const second=surveySurface(result.plan,{x:18,y:10,width:8,height:4});
  const total=collectVisible([first,second]);
  assert.equal(total.clear,0);
  assert.deepEqual(total.observations.map(x=>[x.id,x.visible]),[[2,8],[11,32],[21,24]]);
  assert.throws(()=>collectVisible([first,first]),/交叠/);
  assert.throws(()=>collectVisible([first,{...second,edition:8}]),/不同版/);
  const held=review(board,[sources[0]!,damaged(sources[1]!),sources[2]!],'tester',[]);
  const chosen=pickSurface(held.plan,18,10);
  assert.equal(chosen.visible?.id,2);
  assert.equal(chosen.under.length,0);
});

test('前后版比较同时保留表面变化和被遮住的底层变动',()=>{
  const initial=build();
  const next=materials(5);
  next[1]=changed(next[1]!,10);
  const panel={...board,edition:5};
  const revision=issueReceipt(panel,next,'tester',logFor(next,panel));
  const points=[
    {room:'north',x:8,y:8,note:'边缘'},
    {room:'south',x:18,y:10,note:'最上层'},
    {room:'west',x:45,y:28,note:'背景'},
  ];
  const a=reopenReceipt(initial.proof);
  const b=reopenReceipt(revision);
  const diff=inspectEditionChange(a,b,points);
  assert.deepEqual(diff.positions.map(x=>x.state),['surface-changed','kept','empty']);
  assert.deepEqual(diff.affectedRooms,['north']);
  assert.deepEqual(diff.operations.map(x=>[x.layer,x.id,x.kind]),[['B',11,'changed']]);
  assert.equal(diff.before.receipt,a.receipt);
  assert.equal(diff.after.receipt,b.receipt);
  assert.throws(()=>inspectEditionChange(a,b,[points[0]!,points[0]!]),/位置或标记/);
});

test('已完成试贴还须由独立人员复检各件',()=>{
  const {result,operations}=build();
  const forms=notebook(operations);
  const check=resolveInspections(result.intake,result.plan,result.outcome,forms);
  assert.equal(check.canDisplay,true);
  assert.deepEqual(check.summary.map(x=>[x.layer,x.cleared,x.pending]),[['A',2,0],['B',1,0],['C',1,0]]);
  assert.equal(check.heldOutside,0);
  const self={...forms[0]!,inspector:'tester'};
  const incomplete=resolveInspections(result.intake,result.plan,result.outcome,[self,...forms.slice(1)]);
  assert.equal(incomplete.canDisplay,false);
  assert.equal(incomplete.rows[0]?.status,'unvisited');
  assert.match(incomplete.discardedNotes[0]?.reason??'',/不能批准自己/);
  assert.throws(()=>resolveInspections(result.intake,result.plan,result.outcome,[...forms,forms[0]!]),/重复/);
});

test('扣留意见具有实际部件效力，不吞掉同版其他件的合格结论',()=>{
  const {result,operations}=build();
  const forms=notebook(operations);
  const later={...forms[2]!,id:'another-check',observation:'hold' as const,comment:' 位置偏离 '};
  const manual=resolveInspections(result.intake,result.plan,result.outcome,[...forms,later]);
  assert.equal(manual.canDisplay,false);
  assert.equal(manual.rows.find(x=>x.layer==='B')?.status,'held');
  assert.deepEqual(manual.rows.find(x=>x.layer==='B')?.problems,['位置偏离']);
  assert.equal(manual.rows.find(x=>x.layer==='C')?.status,'cleared');
  const wrongHash={...later,id:'wrong-copy',lotFingerprint:'0'.repeat(64)};
  const clean=resolveInspections(result.intake,result.plan,result.outcome,[...forms,wrongHash]);
  assert.equal(clean.canDisplay,true);
  assert.equal(clean.discardedNotes[0]?.id,'wrong-copy');
  assert.throws(()=>resolveInspections(result.intake,result.plan,result.outcome,[{...later,comment:' '}]),/扣留说明/);
});

test('撤销并重新试贴时，之前的独立复检不再提供展示资格',()=>{
  const {operations,sources}=build();
  const top=operations.at(-1)!;
  const extra=[{...top,kind:'remove' as const,index:9},{...top,kind:'place' as const,index:10},
    {...top,index:11}];
  const result=review(board,sources,'tester',[...operations,...extra]);
  assert.equal(result.outcome.confirmed,true);
  const before=resolveInspections(result.intake,result.plan,result.outcome,notebook(operations));
  assert.equal(before.canDisplay,false);
  assert.deepEqual(before.rows.at(-1)?.problems,['最近一次试贴后缺独立复检']);
  const after=resolveInspections(result.intake,result.plan,result.outcome,notebook([...operations,...extra]));
  assert.equal(after.canDisplay,true);
  assert.equal(after.rows.at(-1)?.inspection,'check-11');
});

test('展台交接可按接收点复算，两版原凭据各自保留',()=>{
  const a=build(4), b=build(8);
  const north={station:'north',receipt:a.proof,notes:notebook(a.operations)};
  const later={station:'north',receipt:b.proof,notes:notebook(b.operations)};
  const south={station:'south',receipt:a.proof,notes:notebook(a.operations)};
  const raw=exportShow([south,later,north]);
  const reply=openShow(raw);
  assert.deepEqual(reply.stations.map(x=>[x.station,x.edition]),[['north',4],['north',8],['south',4]]);
  assert.deepEqual(reply.stations.map(x=>x.view.canDisplay),[true,true,true]);
  assert.equal(reply.fingerprint,digest(raw).toString('hex'));
  assert.deepEqual(openShow(raw,'south').stations,[reply.stations[2]!]);
  assert.deepEqual(openShow(raw,'missing').stations,[]);
  assert.throws(()=>exportShow([north,north]),/只能登记一次/);
  assert.throws(()=>exportShow([{...north,notes:[]}]),/未达到展示资格/);
  assert.throws(()=>openShow(raw,'不合法'),/接收点/);
});

test('交接包内层摘要未通过时不能以新的外层摘要代替',()=>{
  const picked=build();
  const raw=exportShow([{station:'desk',receipt:picked.proof,notes:notebook(picked.operations)}]);
  const moved=Buffer.from(raw);
  const at=moved.indexOf(picked.proof);
  assert.ok(at>0);
  moved[at+8]^=1;
  const body=moved.subarray(0,-32);
  assert.throws(()=>openShow(moved),/交接件摘要/);
  assert.throws(()=>openShow(Buffer.concat([body,digest(body)])),/原件或复检说明/);
  assert.throws(()=>openShow(raw.subarray(0,-1)),/摘要/);
});

test('返工清单区分上游支撑缺失和可正常试贴但尚未动工',()=>{
  const {sources}=build();
  const result=review(board,[damaged(sources[0]!),...sources.slice(1)],'tester',[]);
  const todo=reworkList(result.intake,result.plan,result.outcome);
  assert.equal(todo.layers[0]?.code,'damaged');
  assert.deepEqual(todo.parts.find(x=>x.layer==='C')?.related,[{layer:'B',part:11},{layer:'A',part:1}]);
  const usable=review(board,sources,'tester',[]);
  assert.equal(reworkList(usable.intake,usable.plan,usable.outcome).parts.filter(x=>x.issue==='trial-unplaced').length,4);
  assert.deepEqual(reworkList(usable.intake,usable.plan,usable.outcome).layers,[]);
  assert.throws(()=>reworkList({...usable.intake,edition:7},usable.plan,usable.outcome),/两个版次/);
});

test('拼装的表面区间逐格还原检查',()=>{
  const {result}=build();
  const area={x:0,y:0,width:34,height:27};
  const summary=surveySurface(result.plan,area);
  let bare=0;
  const expected=new Map<number,number>();
  for (let y=0;y<27;y++) {
    for (let x=0;x<34;x++) {
      const tile=[...result.plan.placements].reverse()
        .find(p=>x>=p.x && x<p.x+p.width && y>=p.y && y<p.y+p.height);
      if (tile) {
        expected.set(tile.id,(expected.get(tile.id)??0)+1);
      } else {
        bare++;
      }
      const slab=summary.strips.find(band=>band.top<=y && band.bottom>y)!;
      const span=slab.spans.find(cell=>cell.from<=x && cell.until>x)!;
      assert.equal(span.cover?.id,tile?.id);
    }
  }
  assert.equal(summary.bare,bare);
  assert.deepEqual(summary.visible.map(x=>[x.id,x.area]),[...expected.entries()].sort(([a],[b])=>a-b));
});

test('整箱中各来件的物理位置与输入字节在多种截断点一致',()=>{
  const {sources}=build();
  const raw=packLot(sources);
  const directory=describeLot(raw);
  for (const cut of [directory.payloadStart,directory.payloadStart+1,
      ...directory.records.flatMap(x=>[x.offset+x.bytes-1,x.offset+x.bytes])]) {
    const opened=openLot(raw.subarray(0,cut));
    for (const row of opened.entries) {
      const expected=Math.max(0,Math.min(row.bytes,cut-row.offset));
      assert.equal(row.received,expected);
      assert.equal(row.state,expected===row.bytes?'complete':'incomplete');
    }
    const actual=opened.available.map(x=>[x.serial,digest(x.raw).toString('hex')]);
    const should=directory.records.filter(x=>x.offset+x.bytes<=cut).map(x=>[x.serial,x.fingerprint]);
    assert.deepEqual(actual,should);
  }
});

test('使用不同原件的同版复核不能拼出一张大区域证明',()=>{
  const {result,sources}=build();
  const other=[...sources];
  other[1]=changed(sources[1]!,9);
  const changedAssembly=review(board,other,'tester',logFor(other));
  const first=surveySurface(result.plan,{x:10,y:7,width:3,height:2});
  const second=surveySurface(changedAssembly.plan,{x:14,y:7,width:3,height:2});
  assert.equal(first.visible[0]?.id,11);
  assert.equal(second.visible[0]?.id,11);
  assert.notEqual(first.visible[0]?.origin,second.visible[0]?.origin);
  assert.throws(()=>collectVisible([first,second]),/同版的抽查结果采用了不同来件/);
});

test('持有旧版独立复检的接收点不能批准新版试贴',()=>{
  const previous=build(4);
  const later=build(5);
  const notes=notebook(previous.operations);
  const submitted=resolveInspections(later.result.intake,later.result.plan,later.result.outcome,notes);
  assert.deepEqual(submitted.rows.map(x=>x.status),['unvisited','unvisited','unvisited','unvisited']);
  assert.equal(submitted.discardedNotes.length,4);
  assert.equal(submitted.canDisplay,false);
  assert.throws(()=>exportShow([{station:'school',receipt:later.proof,notes}]),/未达到展示资格/);
  const archive=exportShow([{station:'school',receipt:previous.proof,notes}]);
  assert.equal(openShow(archive).stations[0]?.edition,4);
});

test('没有收错但误用了尚未发生的复检动作，报告保留未复检状态',()=>{
  const {result,operations}=build();
  const forms=notebook(operations);
  const future={...forms[1]!,checkedIndex:99};
  const inspected=resolveInspections(result.intake,result.plan,result.outcome,[forms[0]!,future,...forms.slice(2)]);
  assert.equal(inspected.rows[1]?.status,'unvisited');
  assert.equal(inspected.discardedNotes[0]?.id,future.id);
  assert.equal(inspected.summary[0]?.cleared,1);
  assert.equal(inspected.canDisplay,false);
});

test('不能用另一轮参与者的放置记录补齐现有试贴',()=>{
  const {sources,operations}=build();
  const mixed=operations.map(row=>row.index===1?{...row,participant:'someone-else'}:row);
  const check=review(board,sources,'tester',mixed);
  assert.equal(check.outcome.confirmed,false);
  assert.deepEqual(check.outcome.refused.map(row=>row.reason).slice(0,3),['different-participant','not-placed','support-not-placed']);
  assert.ok(check.plan.approved);
  assert.match(check.outcome.fingerprint,/^[0-9a-f]{64}$/);
});
