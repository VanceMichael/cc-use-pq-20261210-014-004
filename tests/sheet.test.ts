import assert from 'node:assert/strict';
import test from 'node:test';
import { openSheet, packSheet, type Sheet } from '../src/sheet.js';

const sheet: Sheet = {
  edition: 4, layer: 'B',
  pieces: [
    {id: 12, x: -3, y: 24, width: 19, height: 22, under: 2},
    {id: 13, x: 4, y: 33, width: 8, height: 10, under: 9},
  ],
};

test('保留版号、贴纸层次、坐标和底层部件关联', () => {
  const wire = packSheet(sheet);
  assert.deepEqual(openSheet(wire), sheet);
  assert.deepEqual(packSheet(openSheet(wire)), wire);
});

test('坏层独立报告，另一份未变动的层文件仍可读', () => {
  const original = packSheet(sheet);
  const damaged = Buffer.from(original);
  damaged[15] ^= 16;
  assert.throws(() => openSheet(damaged), /摘要/);
  assert.throws(() => openSheet(original.subarray(0,-3)), /长度/);
  assert.deepEqual(openSheet(original), sheet);
});

test('同层部件号保持唯一且坐标有界', () => {
  assert.throws(() => packSheet({...sheet,pieces:[sheet.pieces[0]!,sheet.pieces[0]!]}), /编号重复/);
  assert.throws(() => packSheet({...sheet,pieces:[{...sheet.pieces[0]!,x:2300}]}), /横坐标/);
});
