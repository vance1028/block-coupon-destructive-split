import assert from 'node:assert/strict';
import test from 'node:test';
import { runScenario } from '../src/scenario.mjs';

const PATHS = ['witness', 'aliquots', 'full'];

for (const path of PATHS) {
  test(`合成台架端到端剧本 [${path}] 全部规则自检通过`, async () => {
    const report = await runScenario({ path, writeReport: false });
    const failed = report.checks.filter((c) => !c.ok);
    assert.deepEqual(
      failed.map((f) => ({ name: f.name, detail: f.detail })),
      [],
      `[${path}] 未通过检查：\n${failed.map((f) => `  - ${f.name} :: ${f.detail}`).join('\n')}`,
    );
    assert.equal(report.ok, true);
    assert.equal(report.ingestErrors.length, 0);
  });
}

test('full 剧本的离线装车、恢复重放与曲线对账事实完整', async () => {
  const report = await runScenario({ path: 'full', writeReport: false });
  assert.equal(report.offline.healthDownDuringOutage, true, '应探测到中心不可达');
  assert.equal(report.offline.accepted[0]?.unitId, 'b4', '离线仅放行快照允许的 b4');
  assert.equal(report.offline.rejected[0]?.code, 'OUT_OF_ALLOWED_SCOPE', '快照外 b7 被拒');
  assert.equal(report.offline.replay[0]?.ok, true, '离线队列恢复后重放成功');
  assert.equal(report.diff.traceSatisfiedBefore, false, '曲线到达前 D2 未齐备');
  assert.equal(report.diff.traceSatisfiedAfter, true, '新曲线到达后 D2 齐备');
  assert.ok(report.diff.newSideAfter.includes('q-coupon:b8:21-32'));

  const signedUnits = report.finalState.signoffs.map((s) => s.unitId).sort();
  assert.deepEqual(signedUnits, ['b3', 'b4', 'rem:b8:32-110']);

  // 已压毁的三个试样不在库存
  const stockIds = new Set(report.finalState.stock.map((u) => u.id));
  for (const couponId of ['w2', 'coupon:b8:5-16', 'coupon:b8:21-32']) {
    assert.ok(!stockIds.has(couponId), `${couponId} 已压毁，不应在库`);
  }
  const crushed = report.finalState.coupons.filter((c) => c.status === 'crushed').map((c) => c.id).sort();
  assert.deepEqual(crushed, ['coupon:b8:21-32', 'coupon:b8:5-16', 'w2']);

  // 策略代价对照数字
  assert.equal(report.strategyComparison.witness.b8WholeLength, 110);
  assert.equal(report.strategyComparison.aliquots.maxRemnantLength, 78);
});

test('witness 路线保留 b8 完整长件且不下发第二段切分', async () => {
  const report = await runScenario({ path: 'witness', writeReport: false });
  const b8 = report.finalState.parts.find((p) => p.id === 'b8');
  assert.deepEqual(b8.shape, [0, 110]);
  const b8Unit = report.finalState.stock.find((u) => u.id === 'b8');
  assert.equal(b8Unit.status, 'available');
  assert.equal(b8Unit.length, 110);
  assert.equal(report.finalState.cuts.filter((c) => c.partId === 'b8' && c.stage === 'cut').length, 0);
  // w2 已破检
  assert.ok(report.finalState.qualifications.some((q) => q.id === 'q-w2' && q.passed));
});

test('aliquots 路线产出 78 短件并完成需求二', async () => {
  const report = await runScenario({ path: 'aliquots', writeReport: false });
  const r3 = report.finalState.stock.find((u) => u.id === 'rem:b8:32-110');
  assert.equal(r3.length, 78);
  assert.equal(r3.status, 'signed'); // 剧本中经 D2 实签
  const d2 = report.answers.finalD2;
  assert.equal(d2.trace.satisfied, true);
  assert.ok(!d2.boardable.some((b) => b.unitId === 'rem:b8:32-110'), 'R3 已实签，不再出现在可上车清单');
  // 早期独立合格件 b4 在该路线未办理，始终可领
  assert.ok(d2.boardable.some((b) => b.unitId === 'b4'));
});
