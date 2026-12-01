import { test } from 'node:test';
import assert from 'node:assert/strict';
import {
  iv, add, sub, scale, intersect, nonNegative, minEnvelope,
  energy, overlapDuration, fmtBand, asInterval,
} from './interval.mjs';

test('区间运算保持闭合与保守包络', () => {
  assert.deepEqual(iv(8, 3), [3, 8]);
  assert.deepEqual(add([1, 2], [3, 4]), [4, 6]);
  assert.deepEqual(sub([6, 8], [7, 7]), [-1, 1]);
  assert.deepEqual(nonNegative(sub([4, 7], [4, 6])), [0, 3]);
  assert.deepEqual(scale([6, 8], 2), [12, 16]);
  assert.deepEqual(intersect([1, 5], [4, 9]), [4, 5]);
  assert.equal(intersect([1, 2], [3, 4]), null);
});

test('minEnvelope 给出 min(可用, 定值) 的取值包络', () => {
  // I1：可用 [7,9]，确认定值 5 -> 实际出力被定值压成点 5。
  assert.deepEqual(minEnvelope([7, 9], [5, 5]), [5, 5]);
  // I2 爬坡片内定值带 [4,6]，可用 [5,7] -> 包络 [4,6]。
  assert.deepEqual(minEnvelope([5, 7], [4, 6]), [4, 6]);
});

test('电量与重叠时长换算', () => {
  assert.deepEqual(energy([6, 8], 1), [6, 8]);
  assert.equal(overlapDuration([7, 8], [7, 8]), 1);
  assert.equal(overlapDuration([8, 9], [7, 8]), 0);
  assert.equal(overlapDuration([7.5, 9], [7, 8]), 0.5);
  assert.deepEqual(asInterval(5), [5, 5]);
  assert.equal(fmtBand([2, 3]), '[2, 3]');
  assert.equal(fmtBand([0, 1]), '[0, 1]');
});

test('非法区间端点抛错', () => {
  assert.throws(() => iv(1, 'x'), /有限数值/);
  assert.throws(() => scale([1, 2], -1), /不能为负/);
});
