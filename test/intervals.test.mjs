import assert from 'node:assert/strict';
import test from 'node:test';
import {
  lengthOf, subtractComponents, intersects, containsInterval, splitAtBoundaries,
} from '../src/intervals.mjs';
import { classifyLength } from '../src/model.mjs';

test('半开区间长度与相交判定', () => {
  assert.equal(lengthOf([5, 16]), 11);
  assert.equal(intersects([5, 16], [17, 20]), false);
  assert.equal(intersects([16, 21], [17, 20]), true);
  assert.equal(containsInterval([20, 110], [32, 110]), true);
  assert.equal(containsInterval([0, 17], [5, 16]), true);
});

test('切去两段后 b8 的真实残件连续段为 [0,5)/[16,21)/[32,110)', () => {
  const remnants = subtractComponents([0, 110], [[5, 16], [21, 32]]);
  assert.deepEqual(remnants, [[0, 5], [16, 21], [32, 110]]);
  assert.deepEqual(remnants.map(lengthOf), [5, 5, 78]);
});

test('只切第一段时残件为 [0,5) 与 [16,110)，长 94 只能算短件', () => {
  const remnants = subtractComponents([0, 110], [[5, 16]]);
  assert.deepEqual(remnants, [[0, 5], [16, 110]]);
  assert.equal(lengthOf(remnants[1]), 94);
  assert.equal(classifyLength(110), 'long');
  assert.equal(classifyLength(100), 'long');
  assert.equal(classifyLength(94, { shortMin: 70, longMin: 100 }), 'short');
  assert.equal(classifyLength(78), 'short');
  assert.equal(classifyLength(70), 'short');
  assert.equal(classifyLength(69), 'scrap');
  assert.equal(classifyLength(5), 'scrap');
});

test('边界切分把跨换料单元拆成材料子段', () => {
  const pieces = splitAtBoundaries([12, 110], [17, 20]);
  assert.deepEqual(pieces, [[12, 17], [17, 20], [20, 110]]);
});

test('重叠切除区间会合并，不会产生负长度段', () => {
  const remnants = subtractComponents([0, 100], [[10, 30], [20, 40], [60, 70]]);
  assert.deepEqual(remnants, [[0, 10], [40, 60], [70, 100]]);
});
