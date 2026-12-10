import assert from 'node:assert/strict';
import {review,issueReceipt,reopenReceipt} from '../src/archive/kit-receipt.js';
import {attendance,sceneOf} from '../src/desk/inspection.js';
import {board,damaged,logFor,materials} from '../tests/material.js';

const inputs=materials();
const log=logFor(inputs);
const good=review(board,inputs,'tester',log);
assert.equal(good.outcome.confirmed,true);
assert.deepEqual(good.plan.placements.map(row=>row.id),[1,2,11,21]);
const broken=[inputs[0]!,damaged(inputs[1]!),inputs[2]!];
const held=review(board,broken,'tester',log);
assert.deepEqual(held.plan.placements.map(row=>row.id),[1,2]);
assert.deepEqual(held.plan.rejected.map(row=>row.reason),['missing-piece','support-missing']);
assert.equal(attendance(held.intake,held.plan).layers[1]?.issues[0]?.code,'damaged');
const packed=issueReceipt(board,inputs,'tester',log);
const accepted=reopenReceipt(packed);
assert.equal(accepted.outcome.fingerprint,good.outcome.fingerprint);
assert.deepEqual(sceneOf(accepted.plan,{x:18,y:9,width:3,height:2}).map(x=>x.id),[2,11,21]);
console.log(JSON.stringify({assembled:good.plan.placements.length,problems:held.plan.rejected.length,
  receipt:accepted.receipt,reviewed:accepted.outcome.accepted.length}));
