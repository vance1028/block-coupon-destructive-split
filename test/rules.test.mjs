import assert from 'node:assert/strict';
import test from 'node:test';
import { Ledger } from '../src/ledger.mjs';
import { buildDemandAnswer, evaluateUnit } from '../src/coverage.mjs';
import { makeCrushCurve } from '../src/model.mjs';

const CFG = { shortMin: 70, longMin: 100, sampleMin: 10, strengthMin: 8, transition: [17, 20] };

function freshLedger() {
  return new Ledger(CFG);
}

/** 构造与 fixtures/scenario.json 同构的最小世界（不含设备连接）。 */
function buildWorld() {
  const ledger = freshLedger();
  ledger.registerBatch({ id: 'B1', label: '换料前', at: 0 });
  ledger.registerBatch({ id: 'B2', label: '换料后', at: 0 });
  ledger.declareTransition({
    mold: 'T1', band: [17, 20],
    before: { id: 'B1' }, after: { id: 'B2' }, at: 13,
  });
  ledger.loadInheritedQualifications(
    { sameCavityQualifiedRanges: { a: [0, 17], b: [20, 110] } },
    { mold: 'T1', batchByCavity: { a: 'B1', b: 'B2' } },
  );
  ledger.registerPart({ id: 'b8', mold: 'T1', cavity: 'b', band: [0, 110], shape: [0, 110], at: 11 });
  return { ledger };
}

function crush(ledger, couponId, { strength = 9.2, peakLoad = 11 } = {}) {
  const curve = makeCrushCurve({ strength, peakLoad });
  return ledger.recordPress({ coupon: couponId, stage: 'crushed', ...curve }, { device: 'press', at: 30 });
}

test('换料带必须保留两个不同批次，材料段按边界三分', () => {
  const { ledger } = buildWorld();
  const zone = ledger.zones[0];
  assert.deepEqual(zone.batches, ['B1', 'B2']);
  assert.equal(zone.ambiguous, true);
  const unit = ledger.stock.get('b8');
  const ev = evaluateUnit(ledger, unit);
  assert.deepEqual(ev.materials.map((m) => m.interval), [[0, 17], [17, 20], [20, 110]]);
  assert.deepEqual(ev.materials[1].batches, ['B1', 'B2']);
  assert.equal(ev.materials[1].ambiguous, true);
});

test('切分请求不产生切痕/试样；实际切取才拆分残件', () => {
  const { ledger } = buildWorld();
  ledger.recordCutRequest({ partId: 'b8', from: 5, to: 16, at: 15 });
  assert.equal(ledger.stock.get('b8').status, 'available');
  assert.equal(ledger.coupons.size, 0);

  const { coupon } = ledger.applyActualCut({
    partId: 'b8', from: 5, to: 16, mark: 'CM-A', at: 16, couponId: 'cA',
  });
  assert.equal(coupon.status, 'cut');
  assert.equal(ledger.stock.get('b8').status, 'superseded');
  assert.ok(ledger.stock.has('rem:b8:0-5'));
  assert.ok(ledger.stock.has('rem:b8:16-110'));
  assert.equal(ledger.stock.get('rem:b8:16-110').length, 94);
});

test('开启试验不等于破坏：必须先装机，压碎曲线才核销试样', () => {
  const { ledger } = buildWorld();
  ledger.applyActualCut({ partId: 'b8', from: 5, to: 16, mark: 'CM-A', couponId: 'cA' });
  // 已实际切取即可开启试验；开启本身不装机、不破坏。
  const exp = ledger.startExperiment({ couponId: 'cA', id: 'EXP-A' });
  assert.equal(exp.status, 'started');
  assert.equal(exp.destroyed, false);
  assert.equal(ledger.coupons.get('cA').status, 'cut'); // 尚未 mount

  // 未装机直接报压碎 -> 拒绝
  assert.throws(() => crush(ledger, 'cA'), (err) => err.code === 'NOT_MOUNTED');
  assert.equal(ledger.coupons.get('cA').status, 'cut');

  ledger.mountCoupon({ couponId: 'cA' });
  const out = crush(ledger, 'cA');
  assert.equal(out.destroyed, true);
  assert.equal(ledger.coupons.get('cA').status, 'crushed');
  assert.equal(ledger.experiments.get('EXP-A').status, 'completed');
});

test('合格依据按腔隔离：腔 a 的既有凭据不能覆盖腔 b 的旧侧段', () => {
  const { ledger } = buildWorld();
  // b8 整件尚未切；直接评估：[20,110] 由 q-inh-b 覆盖，[0,17] 无腔 b 凭据。
  const ev = evaluateUnit(ledger, ledger.stock.get('b8'));
  const byInterval = Object.fromEntries(ev.segments.map((s) => [JSON.stringify(s.interval), s]));
  assert.equal(byInterval['[20,110]'].state, 'covered');
  assert.equal(byInterval['[0,17]'].state, 'uncovered');
  assert.ok(byInterval['[20,110]'].evidence.some((e) => e.qualificationId === 'q-inh-b'));
  assert.ok(!byInterval['[0,17]'].evidence.some((e) => e.qualificationId === 'q-inh-a'));

  const d = ledger.createDemand({ id: 'D1', policy: 'length', minClass: 'short' });
  const ans = buildDemandAnswer(ledger, d);
  const b8Blocked = ans.blocked.find((b) => b.unitId === 'b8');
  assert.ok(b8Blocked);
  assert.match(b8Blocked.reasons.join('；'), /覆盖状态 partial|uncovered/);
});

test('第一段破检后，腔 b 旧侧 [0,17) 获得直接依据并扩展代表带', () => {
  const { ledger } = buildWorld();
  ledger.applyActualCut({ partId: 'b8', from: 5, to: 16, mark: 'CM-A', couponId: 'cA' });
  ledger.mountCoupon({ couponId: 'cA' });
  const { qualification: qA } = crush(ledger, 'cA', { strength: 9.2 });
  assert.equal(qA.passed, true);
  assert.equal(qA.cavity, 'b');
  assert.deepEqual(qA.scope, [0, 17]); // 代表整个确定旧料带
  assert.deepEqual(qA.sampledInterval, [5, 16]);

  const tail = ledger.stock.get('rem:b8:16-110');
  const ev = evaluateUnit(ledger, tail);
  const oldBit = ev.segments.find((s) => JSON.stringify(s.interval) === '[16,17]');
  assert.equal(oldBit.state, 'covered');
  assert.ok(oldBit.evidence.some((e) => e.qualificationId === 'q-cA'));
  const amb = ev.segments.find((s) => s.ambiguous);
  assert.equal(amb.state, 'uncovered'); // 侧翼样品不覆盖不确定带
});

test('两段切样后 R3=[32,110) 长 78 仅短件且全覆盖；D2 两侧证据齐备', () => {
  const { ledger } = buildWorld();
  ledger.applyActualCut({ partId: 'b8', from: 5, to: 16, mark: 'CM-A', couponId: 'cA' });
  ledger.mountCoupon({ couponId: 'cA' }); crush(ledger, 'cA', { strength: 9.2 });
  ledger.applyActualCut({ partId: 'b8', from: 21, to: 32, mark: 'CM-B', couponId: 'cB' });
  ledger.mountCoupon({ couponId: 'cB' }); crush(ledger, 'cB', { strength: 9.6 });

  const r3 = ledger.stock.get('rem:b8:32-110');
  assert.equal(r3.length, 78);
  const ev = evaluateUnit(ledger, r3);
  assert.equal(ev.coverageState, 'covered');
  assert.equal(ev.lengthClass, 'short');

  const d2 = ledger.createDemand({
    id: 'D2', policy: 'trace', minClass: 'short',
    target: { mold: 'T1', cavity: 'b', transition: [17, 20] },
  });
  const ans = buildDemandAnswer(ledger, d2);
  assert.equal(ans.trace.satisfied, true);
  assert.deepEqual(ans.trace.oldSide.map((x) => x.qualificationId), ['q-cA']);
  assert.deepEqual(ans.trace.newSide.map((x) => x.qualificationId), ['q-cB']);
  assert.ok(ans.boardable.some((b) => b.unitId === 'rem:b8:32-110'));
});

test('强度不足的曲线出具失败依据并冻结代表范围', () => {
  const { ledger } = buildWorld();
  ledger.applyActualCut({ partId: 'b8', from: 21, to: 32, mark: 'CM-BAD', couponId: 'cBad' });
  ledger.mountCoupon({ couponId: 'cBad' });
  const out = crush(ledger, 'cBad', { strength: 6.1, peakLoad: 7.4 });
  assert.equal(out.qualification.passed, false);
  const r3 = ledger.stock.get('rem:b8:32-110');
  const ev = evaluateUnit(ledger, r3);
  assert.equal(ev.coverageState, 'frozen');
  const d = ledger.createDemand({ id: 'D1', policy: 'length' });
  const ans = buildDemandAnswer(ledger, d);
  assert.ok(ans.blocked.find((b) => b.unitId === 'rem:b8:32-110'));
});

test('真正穿过换料带的试样可覆盖不确定段（双批次）', () => {
  const { ledger } = buildWorld();
  // [14,24) 长 10，正好满足 sampleMin，且穿过 [17,20)。
  ledger.applyActualCut({ partId: 'b8', from: 14, to: 24, mark: 'CM-X', couponId: 'cX' });
  ledger.mountCoupon({ couponId: 'cX' });
  const { qualification: qX } = crush(ledger, 'cX', { strength: 8.5 });
  assert.equal(qX.coversAmbiguity, true);
  assert.deepEqual(qX.scope, [14, 24]);
  const mid = ledger.stock.get('rem:b8:24-110'); // 切后右侧残件
  // 不确定带本身被切除区间覆盖；验证 qX 对带内段的覆盖判定
  const probeUnit = { id: 'probe', partId: 'b8', cavity: 'b', interval: [17, 20], length: 3, status: 'available' };
  const ev = evaluateUnit(ledger, probeUnit);
  assert.equal(ev.segments[0].state, 'covered');
  assert.ok(ev.segments[0].evidence.some((e) => e.qualificationId === 'q-cX'));
  assert.ok(mid);
});

test('领取与实签幂等；已实签件不能再发；压毁试样不在库存', async () => {
  const { ledger } = buildWorld();
  // 给 b4 式独立合格件
  ledger.registerBatch({ id: 'BE', label: 'early' });
  ledger.registerPart({ id: 'b4', mold: 'T0', cavity: 'a', band: [0, 105], shape: [0, 105], batchId: 'BE' });
  ledger.qualifications.set('q-b4', {
    id: 'q-b4', kind: 'direct', source: 'prior', mold: 'T0', cavity: 'a',
    sampledInterval: [40, 51], scope: [0, 105], passed: true, batches: ['BE'],
    strength: 9.1, strengthMin: 8, at: 0,
  });
  const d = ledger.createDemand({ id: 'D1', policy: 'length' });
  const r1 = await ledger.receive({ opId: 'OP-1', demandId: 'D1', unitId: 'b4' });
  assert.equal(r1.signoff.unitId, 'b4');
  assert.equal(ledger.stock.get('b4').status, 'signed');
  // 同 opId 重放返回同一结果
  const r2 = await ledger.receive({ opId: 'OP-1', demandId: 'D1', unitId: 'b4' });
  assert.equal(r2.signoff.id, r1.signoff.id);
  assert.equal([...ledger.signoffs.values()].filter((s) => s.unitId === 'b4').length, 1);
  // 新 opId 再领 -> 冲突
  await assert.rejects(
    () => ledger.receive({ opId: 'OP-2', demandId: 'D1', unitId: 'b4' }),
    (err) => err.code === 'ALREADY_SIGNED',
  );

  // 压毁试样不构成库存单元
  ledger.applyActualCut({ partId: 'b8', from: 5, to: 16, mark: 'CM-A', couponId: 'cA' });
  ledger.mountCoupon({ couponId: 'cA' }); crush(ledger, 'cA');
  const stockIds = new Set(ledger.stock.keys());
  assert.ok(!stockIds.has('cA'));
  assert.equal(ledger.coupons.get('cA').status, 'crushed');
});

test('晚到的合格数据只追加证据，不改变已实签实物状态', async () => {
  const { ledger } = buildWorld();
  ledger.registerBatch({ id: 'BE', label: 'early' });
  ledger.registerPart({ id: 'b4', mold: 'T0', cavity: 'a', band: [0, 105], shape: [0, 105], batchId: 'BE' });
  ledger.qualifications.set('q-b4', {
    id: 'q-b4', kind: 'direct', source: 'prior', mold: 'T0', cavity: 'a',
    sampledInterval: [40, 51], scope: [0, 105], passed: true, batches: ['BE'], strength: 9.1, at: 0,
  });
  ledger.createDemand({ id: 'D1', policy: 'length' });
  await ledger.receive({ opId: 'OP-SIGNED', demandId: 'D1', unitId: 'b4' });
  // 模拟晚到曲线追加一条新的合格依据（不同 q id，同范围）
  ledger.qualifications.set('q-b4-late', {
    id: 'q-b4-late', kind: 'direct', source: 'press-crush-late', mold: 'T0', cavity: 'a',
    sampledInterval: [40, 51], scope: [0, 105], passed: true, batches: ['BE'], strength: 9.9, at: 99,
  });
  assert.equal(ledger.stock.get('b4').status, 'signed');
  assert.equal([...ledger.signoffs.values()].length, 1);
  await assert.rejects(
    () => ledger.receive({ opId: 'OP-LATE-REISSUE', demandId: 'D1', unitId: 'b4' }),
    (err) => err.code === 'ALREADY_SIGNED',
  );
});
