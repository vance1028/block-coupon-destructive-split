import assert from 'node:assert/strict';
import test from 'node:test';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { mkdtemp, rm } from 'node:fs/promises';
import { Ledger } from '../src/ledger.mjs';
import { createCenter } from '../src/http.mjs';
import { OfflineProcurementClient } from '../src/procurement.mjs';
import { makeCrushCurve } from '../src/model.mjs';

async function jsonFetch(url, options) {
  const res = await fetch(url, options);
  const json = await res.json().catch(() => ({}));
  return { status: res.status, json };
}

function seededLedger() {
  const ledger = new Ledger({ shortMin: 70, longMin: 100, sampleMin: 10, strengthMin: 8 });
  ledger.registerBatch({ id: 'BE', label: '早期批次' });
  ledger.registerPart({ id: 'b4', mold: 'T0', cavity: 'a', band: [0, 105], shape: [0, 105], batchId: 'BE' });
  ledger.qualifications.set('q-b4', {
    id: 'q-b4', kind: 'direct', source: 'prior-record', mold: 'T0', cavity: 'a',
    sampledInterval: [40, 51], scope: [0, 105], passed: true, batches: ['BE'],
    strength: 9.1, strengthMin: 8, at: 0,
  });
  ledger.createDemand({ id: 'D1', title: '长度需求', policy: 'length', minClass: 'short' });
  return ledger;
}

test('中心 HTTP：健康、看板、需求应答与接收冲突码', async () => {
  const ledger = seededLedger();
  const center = await createCenter(ledger);
  try {
    const health = await jsonFetch(`${center.url}/api/health`);
    assert.equal(health.status, 200);
    assert.equal(health.json.ok, true);

    const home = await fetch(`${center.url}/`);
    const html = await home.text();
    assert.equal(home.status, 200);
    assert.match(html, /取样破检与采购接收/);

    const ans = await jsonFetch(`${center.url}/api/procurement/answer?demandId=D1`);
    assert.equal(ans.status, 200);
    assert.deepEqual(ans.json.boardable.map((b) => b.unitId), ['b4']);

    const recv = await jsonFetch(`${center.url}/api/procurement/receive`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ opId: 'HTTP-1', demandId: 'D1', unitId: 'b4' }),
    });
    assert.equal(recv.status, 201);
    assert.equal(recv.json.signoff.unitId, 'b4');

    const dup = await jsonFetch(`${center.url}/api/procurement/receive`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ opId: 'HTTP-2', demandId: 'D1', unitId: 'b4' }),
    });
    assert.equal(dup.status, 409);
    assert.equal(dup.json.error.code, 'ALREADY_SIGNED');

    const state = await jsonFetch(`${center.url}/api/state`);
    assert.equal(state.json.signoffs.length, 1);
  } finally {
    await center.stop();
  }
});

test('HTTP 工位链路：换料登记→两段切痕→装机→试验→曲线→依据→需求应答', async () => {
  const ledger = new Ledger({ shortMin: 70, longMin: 100, sampleMin: 10, strengthMin: 8 });
  const center = await createCenter(ledger);
  const post = (p, body) => jsonFetch(`${center.url}${p}`, {
    method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body),
  });
  try {
    await post('/api/station/batches', { id: 'B1', label: '料一' });
    await post('/api/station/batches', { id: 'B2', label: '料二' });
    await post('/api/station/feed-change', {
      mold: 'T1', band: [17, 20], before: { id: 'B1' }, after: { id: 'B2' },
    });
    await post('/api/station/parts', {
      id: 'b8', mold: 'T1', cavity: 'b', band: [0, 110], shape: [0, 110],
    });
    // 请求阶段不产生切痕
    const reqCut = await post('/api/station/cuts', { part: 'b8', from: 5, to: 16, stage: 'requested' });
    assert.equal(reqCut.json.cut.stage, 'requested');
    assert.equal(ledger.stock.get('b8').status, 'available');

    // 第一段实际切取 → 装机 → 开试验（未破坏）→ 压碎曲线
    const cutA = await post('/api/station/cuts', {
      part: 'b8', from: 5, to: 16, stage: 'cut', mark: 'CM-HTTP-A', couponId: 'cA',
    });
    assert.equal(cutA.json.coupon.status, 'cut');
    await post('/api/station/mount', { couponId: 'cA' });
    const exp = await post('/api/station/experiments', { couponId: 'cA', id: 'EXP-HTTP-A' });
    assert.equal(exp.json.destroyed, false);
    const pressA = await post('/api/station/press', { coupon: 'cA', stage: 'crushed', ...makeCrushCurve({ strength: 9.2 }) });
    assert.equal(pressA.json.qualification.passed, true);
    assert.deepEqual(pressA.json.qualification.scope, [0, 17]);
    assert.equal(ledger.coupons.get('cA').status, 'crushed');

    // 仅切 A 时，[16,110) 残件横跨不确定带，覆盖不全
    await post('/api/procurement/demands', { id: 'D1', policy: 'length', minClass: 'short' });
    const ans1 = await jsonFetch(`${center.url}/api/procurement/answer?demandId=D1`);
    const tailBlocked = ans1.json.blocked.find((b) => b.unitId === 'rem:b8:16-110');
    assert.ok(tailBlocked && tailBlocked.coverageState === 'partial');

    // 第二段切取并破检
    await post('/api/station/cuts', { part: 'b8', from: 21, to: 32, stage: 'cut', mark: 'CM-HTTP-B', couponId: 'cB' });
    await post('/api/station/mount', { couponId: 'cB' });
    await post('/api/station/experiments', { couponId: 'cB', id: 'EXP-HTTP-B' });
    const pressB = await post('/api/station/press', { coupon: 'cB', stage: 'crushed', ...makeCrushCurve({ strength: 9.6 }) });
    assert.deepEqual(pressB.json.qualification.scope, [20, 110]);

    // 需求二：跨换料两侧证据齐备，R3 短件可上车
    await post('/api/procurement/demands', {
      id: 'D2', policy: 'trace', minClass: 'short',
      target: { mold: 'T1', cavity: 'b', transition: [17, 20] },
    });
    const ans2 = await jsonFetch(`${center.url}/api/procurement/answer?demandId=D2`);
    assert.equal(ans2.json.trace.satisfied, true);
    const r3 = ans2.json.boardable.find((b) => b.unitId === 'rem:b8:32-110');
    assert.ok(r3 && r3.length === 78 && r3.lengthClass === 'short');
    assert.ok(r3.cutMarks.includes('CM-HTTP-B'));
    assert.ok(r3.curves.some((c) => c.summary.strength === 9.6));
  } finally {
    await center.stop();
  }
});

test('采购终端离线：缓存范围放行、范围外拒绝、断链确认、恢复幂等重放', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'offline-client-'));
  const cacheFile = join(dir, 'queue.json');
  const ledger = seededLedger();
  const center = await createCenter(ledger);
  const client = new OfflineProcurementClient({ baseUrl: center.url, cacheFile });
  try {
    await client.syncSnapshot(['D1']);
    const receipt = client.confirmOffline({ opId: 'OL-1', demandId: 'D1', unitId: 'b4' });
    assert.equal(receipt.offline, true);
    assert.equal(receipt.id, 'OL-1');

    assert.throws(
      () => client.confirmOffline({ opId: 'OL-X', demandId: 'D1', unitId: 'b-does-not-exist' }),
      (err) => err.code === 'OUT_OF_ALLOWED_SCOPE',
    );

    // 中心失联
    await center.stop();
    await assert.rejects(fetch(`${center.url}/api/health`, { signal: AbortSignal.timeout(1000) }));
    // 离线操作仍在本地队列中
    assert.equal(client.outbox.length, 1);

    // 中心恢复（同端口）
    await center.start();
    await new Promise((resolve) => setTimeout(resolve, 150));
    const replay = await client.replayOutbox();
    assert.equal(replay[0].ok, true);
    assert.equal(replay[0].result.signoff.unitId, 'b4');

    // 同 opId 直接重放 HTTP：幂等返回同一签收
    const dup = await jsonFetch(`${center.url}/api/procurement/receive`, {
      method: 'POST', headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ opId: 'OL-1', demandId: 'D1', unitId: 'b4', via: 'offline', offline: true }),
    });
    assert.equal(dup.status, 201);
    const signoffs = [...ledger.signoffs.values()].filter((s) => s.unitId === 'b4');
    assert.equal(signoffs.length, 1);
    assert.equal(dup.json.signoff.id, signoffs[0].id);
  } finally {
    await center.stop().catch(() => {});
    await rm(dir, { recursive: true, force: true });
  }
});
