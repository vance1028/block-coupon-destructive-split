// 本机合成台架端到端剧本：
// 用真实协议连接五台现场设备 + 独立压机端点，按 fixtures/scenario.json 的时钟
// 推进原始来件，完成“批次登记 → 切分 → 装机 → 破检曲线 → 覆盖判定 →
// 两份用途的采购应答 → 离线装车 → 恢复后曲线对账 → 实签终局”的完整闭环。
//
// path:
//   full      两条证据路线都走，并含中心失联/恢复与实签终局（npm run demo）
//   witness   只走“独立见证件覆盖已确定材料”路线，b8 长件保持完整但疑腔冻结
//   aliquots  只走“长件切下边界两侧两段各破检”路线，展示不可补回的长度代价

import { openBench } from '../tools/device.mjs';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { Ledger } from './ledger.mjs';
import { Station } from './station.mjs';
import { Procurement, OfflineProcurementClient } from './procurement.mjs';
import { createCenter } from './http.mjs';
import { DeviceLink, ControllerLink, waitUntil } from './devices/link.mjs';
import { loadFixture, makeCrushCurve, classifyLength, ROOT } from './model.mjs';
import { subtractComponents } from './intervals.mjs';

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

function seedPriorChain(ledger, spec) {
  const curve = makeCrushCurve({ strength: spec.strength, peakLoad: Number((spec.strength * 1.22).toFixed(2)) });
  const resultId = `press:${spec.couponId}`;
  ledger.results.set(resultId, {
    id: resultId, couponId: spec.couponId, stage: 'crushed', at: 0,
    load: curve.load, head: curve.head, peakLoad: curve.peakLoad, strength: curve.strength,
    strengthMin: ledger.config.strengthMin, sampleLength: spec.sampledInterval[1] - spec.sampledInterval[0],
    sampleMin: ledger.config.sampleMin, headPosition: curve.headEnd, terminal: true, passed: true,
    curveSummary: { points: curve.load.length, peakLoad: curve.peakLoad, strength: curve.strength, headEnd: curve.headEnd },
    device: 'prior-record',
  });
  ledger.qualifications.set(spec.qId, {
    id: spec.qId, kind: 'direct', source: 'prior-record', mold: spec.mold, cavity: spec.cavity,
    sampledInterval: [...spec.sampledInterval], scope: [...spec.scope], exactScope: false,
    coversAmbiguity: false, batches: [spec.batchId], passed: true, strength: spec.strength,
    strengthMin: ledger.config.strengthMin, couponId: spec.couponId, resultId,
    cutMark: spec.cutMark, chain: { cutMark: spec.cutMark, crushedAt: 0, curvePoints: curve.load.length }, at: 0,
  });
}

export async function runScenario(options = {}) {
  const path = options.path ?? 'full';
  const fixture = options.fixture ?? await loadFixture(options.fixturePath);
  const onLog = options.onLog ?? (() => {});
  const logs = [];
  const ingestErrors = [];
  const checks = [];
  const check = (name, ok, detail = '') => {
    checks.push({ name, ok: Boolean(ok), detail: typeof detail === 'string' ? detail : JSON.stringify(detail) });
    onLog({ kind: 'check', name, ok: Boolean(ok), detail });
  };
  const log = (phase, action, detail) => {
    const entry = { at: ledger?.clock ?? 0, phase, action, detail };
    logs.push(entry);
    onLog({ kind: 'log', ...entry });
  };

  const ledger = new Ledger({ ...fixture.parameters, ...(fixture.parameters.press ?? {}) });
  const station = new Station(ledger);
  const procurement = new Procurement(ledger);

  const bench = await openBench(fixture);
  const controller = await new ControllerLink({ port: bench.addresses.controller }).connect();
  const links = new Map();
  for (const [id, addr] of Object.entries(bench.addresses.devices)) {
    const link = new DeviceLink({
      id, mode: addr.mode, port: addr.port,
      onObservation: (obs) => ledger.ingestObservation(obs),
      onGap: (info) => ledger.recordGap(id, info.boot, info),
      onError: (err, obs) => ingestErrors.push({ device: id, kind: obs?.kind, error: err.message }),
    });
    await link.connect();
    links.set(id, link);
  }
  station.links = links;

  const cacheFile = join(ROOT, '.run', 'procurement-offline.json');
  const center = await createCenter(ledger, { station, procurement, bench: { controller } });
  const client = new OfflineProcurementClient({ baseUrl: center.url, cacheFile });

  const api = async (p, body, method = 'POST') => {
    const res = await fetch(`${center.url}${p}`, {
      method, headers: { 'content-type': 'application/json' },
      body: method === 'POST' ? JSON.stringify(body ?? {}) : undefined,
    });
    const json = await res.json().catch(() => ({}));
    return { status: res.status, json };
  };

  const advanceTo = async (to) => {
    await controller.advance(to);
    await sleep(25); // 本机回环广播落账
  };
  const inject = async (device, kind, body) => {
    await controller.inject(device, kind, body);
    await sleep(25);
  };
  const waitFor = (fn, label, timeout = 4000) => waitUntil(fn, { timeout, label });

  const answers = {};
  const offline = { accepted: [], rejected: [], replay: [], healthDownDuringOutage: null };
  let answerBeforeCurve = null;
  let answerAfterCurve = null;

  try {
    log('setup', '启动本机合成台架与本地中心', {
      devicePorts: bench.addresses.devices, center: center.url, path,
    });
    check('台架六端点（含独立压机）全部以真实格式连通', links.size === fixture.devices.length,
      `links=${links.size}/${fixture.devices.length}`);

    // ---- 早期独立合格件 b4（T0 独立批次，完整既往链条）：始终可领 ----
    ledger.registerBatch({ id: 'B-EARLY', label: '早期独立批次 B-EARLY（T0）', origin: 'prior-record', at: 0 });
    station.registerPart({ id: 'b4', mold: 'T0', cavity: 'a', band: [0, 105], shape: [0, 105], batchId: 'B-EARLY', source: 'prior-independent', at: 0 });
    seedPriorChain(ledger, {
      partId: 'b4', cavity: 'a', mold: 'T0', batchId: 'B-EARLY',
      couponId: 'c-b4-prior', qId: 'q-b4', sampledInterval: [40, 51], scope: [0, 105],
      strength: 9.1, cutMark: 'CM-b4-PRIOR-40-51',
    });

    // ---- 早班已取件 b3：counter 的 receipt 来件稍后到达 ----
    ledger.registerBatch({ id: 'B-PRIOR', label: '早班批次 B-PRIOR', origin: 'prior-record', at: 0 });
    station.registerPart({ id: 'b3', mold: 'T0', cavity: 'b', band: [0, 101], shape: [0, 101], batchId: 'B-PRIOR', source: 'prior-shift', at: 0 });
    seedPriorChain(ledger, {
      partId: 'b3', cavity: 'b', mold: 'T0', batchId: 'B-PRIOR',
      couponId: 'c-b3-prior', qId: 'q-b3', sampledInterval: [10, 21], scope: [0, 101],
      strength: 8.8, cutMark: 'CM-b3-PRIOR-10-21',
    });

    // ---- 新一模 T1 型腔 a 的长件 b7 与留存见证件 w2（12，已切未破） ----
    station.registerPart({
      id: 'b7', mold: 'T1', cavity: 'a', band: [0, 110], shape: [0, 110],
      source: 'retained-witness-catalog', lineage: { witness: fixture.parameters.retainedWitness.id }, at: 0,
    });
    const witness = fixture.parameters.retainedWitness;
    const w2 = station.registerRetainedWitness({
      id: witness.id, part: witness.part, length: witness.length, from: 0, to: witness.length,
      mark: `CM-${witness.part}-WITNESS-w2`, at: 0,
    });
    check('留存见证件 w2 已实际切取但未破检', w2.status === 'cut' && w2.length === 12,
      `w2.status=${w2.status} length=${w2.length}`);
    check('取走 w2 后 b7 残件按实际连续长度重算为 98（短件）',
      ledger.stock.has('rem:b7:12-110') && ledger.stock.get('rem:b7:12-110').length === 98,
      [...ledger.stock.values()].filter((u) => u.partId === 'b7').map((u) => `${u.id}:${u.interval}`));

    // ---- 按时钟推进剧本原始来件（时钟单调） ----
    await advanceTo(5); // old/eject
    await waitFor(() => ledger.cycles.has('T1:41'), '顶出冲次来件入账');
    const cycle = ledger.cycles.get('T1:41');
    log('field', '旧模台上报顶出', { stroke: cycle.stroke, cavities: cycle.cavities, feedTicks: cycle.feedTicks });
    check('旧模台顶出/冲次/进料脉冲/型腔候选入账',
      cycle.stroke === 41 && JSON.stringify(cycle.cavities) === '["a","b"]' && JSON.stringify(cycle.feedTicks) === '[12,32]');

    await advanceTo(11); // new/position b8
    await waitFor(() => ledger.parts.has('b8'), '新测头脱离位置/条带入账');
    const b8 = ledger.parts.get('b8');
    log('field', '新测头补报 b8 脱离位置与条带', { cavity: b8.cavity, feedBand: b8.band });
    check('b8 按新测头登记为型腔 b、条带 [0,110]', b8.cavity === 'b' && b8.band[0] === 0 && b8.band[1] === 110);

    await advanceTo(13); // sensor/transition
    await waitFor(() => ledger.zones.length === 1, '换料带来件入账');
    // 工位据传感器事实登记换料：至少保留两个仍可能夹带的批次。
    const zone = station.declareFeedChange({
      mold: 'T1', band: fixture.parameters.transition,
      before: { id: 'B1', label: '换料前再生料 B1（进料脉冲 12 段）' },
      after: { id: 'B2', label: '换料后再生料 B2（进料脉冲 32 段）' },
      source: 'station-after-sensor-transition', at: 13,
    });
    station.loadInheritedParameters(fixture.parameters, { mold: 'T1', batchByCavity: { a: 'B1', b: 'B2' } });
    log('batch', '换料登记：不确定带 [17,20) 同时保留 B1/B2', { zone: zone.interval, batches: zone.batches });
    check('换料带保留两个可能夹带批次', JSON.stringify(zone.batches) === '["B1","B2"]'
      && ledger.batches.has('B1') && ledger.batches.has('B2'));
    check('既有取样凭据按腔限定装载（a:[0,17] / b:[20,110]）',
      ledger.qualifications.has('q-inh-a') && ledger.qualifications.has('q-inh-b')
      && ledger.qualifications.get('q-inh-a').cavity === 'a'
      && ledger.qualifications.get('q-inh-b').cavity === 'b');

    await advanceTo(15); // actuator/cut requested b8 [5,16]
    await waitFor(() => ledger.cuts.has('b8:5-16'), '切分请求入账');
    const requestedCut = ledger.cuts.get('b8:5-16');
    check('切分请求只是请求：b8 整件仍在库、未生成试样',
      requestedCut.stage === 'requested' && ledger.stock.get('b8')?.status === 'available'
      && !ledger.coupons.has('coupon:b8:5-16'),
      `stage=${requestedCut.stage} b8=${ledger.stock.get('b8')?.status}`);
    log('cut', '收到 b8 [5,16) 切分请求（stage=requested），物理切痕尚未发生');

    // ---- 路线分叉 ----
    const doWitness = path === 'full' || path === 'witness';
    const doAliquots = path === 'full' || path === 'aliquots';

    if (path === 'witness') {
      ledger.emit('cut-decision', { at: 15, part: 'b8', interval: [5, 16], decision: 'defer', reason: '见证路线：不切 b8，长件保持完整待交' });
      log('strategy', '选择独立见证件路线：暂缓 b8 切分，b8 保持 110 完整长度');
    }

    let couponAId = null;
    let couponBId = null;

    if (doAliquots) {
      // 第一段 [5,16) 实际切取（t=16，真实切痕由执行机构上报）
      await advanceTo(16);
      await inject('actuator', 'cut', { part: 'b8', from: 5, to: 16, stage: 'cut', mark: 'CM-T1-b8-A-05-16', kerf: 2 });
      couponAId = 'coupon:b8:5-16';
      await waitFor(() => ledger.coupons.has(couponAId), '切痕 A 生成试样');
      log('cut', 'b8 第一段 [5,16) 实际切取，切痕 CM-T1-b8-A-05-16', {
        coupon: couponAId,
        remnants: [...ledger.stock.values()].filter((u) => u.partId === 'b8' && u.status !== 'superseded').map((u) => `${u.id}(${u.length})`),
      });
      check('切 A 后残件为 [0,5) 与 [16,110)',
        ledger.stock.has('rem:b8:0-5') && ledger.stock.has('rem:b8:16-110')
        && ledger.stock.get('rem:b8:16-110').length === 94);
    }

    // t=20：计数终端 receipt b3（时钟单调推进，先于 22 之后的动作）
    await advanceTo(20);
    await waitFor(() => ledger.pickups.has('pickup:b3:0-101'), 'counter 收货来件入账');
    const b3Pickup = ledger.pickups.get('pickup:b3:0-101');
    log('receipt', '计数终端上报 b3 段 [0,101) phase=taken', { pickup: b3Pickup.id, status: b3Pickup.status });
    check('b3 收货来件形成实际领取记录并占用实物', b3Pickup.status === 'loaded' && ledger.stock.get('b3').status === 'loaded');

    if (doAliquots) {
      // A 装机 → 开启试验（不破坏）→ t=24 真实压碎曲线
      station.mountCoupon({ couponId: couponAId, at: 22, fixture: 'press-1' });
      const expA = station.startExperiment({ couponId: couponAId, id: 'EXP-A', at: 23 });
      check('开启试验不代表破坏：A 试样仍 mounted、experiment.destroyed=false',
        ledger.coupons.get(couponAId).status === 'mounted' && expA.destroyed === false
        && !ledger.results.has(`press:${couponAId}`));

      await advanceTo(24);
      const curveA = makeCrushCurve({ strength: 9.2, peakLoad: 11.0 });
      await inject('press', 'press', { coupon: couponAId, stage: 'crushed', ...curveA });
      await waitFor(() => ledger.qualifications.has(`q-${couponAId}`), 'A 破检合格依据出具');
      const qA = ledger.qualifications.get(`q-${couponAId}`);
      check('A 链完整且合格：强度 9.2≥8、样长 11≥10，代表带扩展为腔 b 旧侧 [0,17)',
        qA.passed && qA.strength === 9.2 && qA.scope[0] === 0 && qA.scope[1] === 17
        && qA.cutMark === 'CM-T1-b8-A-05-16' && qA.chain.curvePoints >= 2,
        { scope: qA.scope, strength: qA.strength });
      check('A 压毁后试样状态 crushed 且不在可领库存',
        ledger.coupons.get(couponAId).status === 'crushed'
        && ![...ledger.stock.values()].some((u) => u.id === couponAId));
    }

    if (doWitness) {
      // 独立见证件 w2 装机、开试验、压毁（一份破检覆盖已确定的腔 a 旧料带）
      station.mountCoupon({ couponId: 'w2', at: 25, fixture: 'press-2' });
      station.startExperiment({ couponId: 'w2', id: 'EXP-W', at: 26 });
      await advanceTo(27);
      const curveW = makeCrushCurve({ strength: 9.8, peakLoad: 12.0 });
      await inject('press', 'press', { coupon: 'w2', stage: 'crushed', ...curveW });
      await waitFor(() => ledger.qualifications.has('q-w2'), 'w2 见证破检依据出具');
      const qW = ledger.qualifications.get('q-w2');
      log('witness', '独立见证件 w2 完成一次破检，覆盖腔 a 已确定材料带 [0,17)', {
        strength: qW.strength, scope: qW.scope, curvePoints: qW.chain.curvePoints,
      });
      check('见证件一份破检覆盖已确定材料（腔 a / B1 / [0,17)）',
        qW.passed && qW.cavity === 'a' && JSON.stringify(qW.scope) === '[0,17]' && qW.batches[0] === 'B1');
    }

    if (doAliquots) {
      // 第二段 [21,32)：工位向 actuator 下发切分指令（真实请求/回执/命令日志），再以切痕上报落地
      const orderB = await station.issueCutOrder('actuator', { part: 'b8', from: 21, to: 32, opId: 'ORDER-B-21-32' });
      check('切分指令经设备协议送达并取得 received 回执', orderB.receipt.type === 'received' && orderB.id === 'ORDER-B-21-32');
      await advanceTo(28);
      await inject('actuator', 'cut', { part: 'b8', from: 21, to: 32, stage: 'cut', mark: 'CM-T1-b8-B-21-32', kerf: 2 });
      couponBId = 'coupon:b8:21-32';
      await waitFor(() => ledger.coupons.has(couponBId), '切痕 B 生成试样');
      const b8UnitsAfterB = [...ledger.stock.values()].filter((u) => u.partId === 'b8' && u.status !== 'superseded')
        .map((u) => ({ id: u.id, interval: u.interval, length: u.length }));
      log('cut', 'b8 第二段 [21,32) 实际切取；两段切完后的真实残件', b8UnitsAfterB);
      check('两段切完后 b8 残件为 [0,5)/[16,21)/[32,110)，最长连续段 78（仅短件）',
        ledger.stock.get('rem:b8:32-110')?.length === 78
        && ledger.stock.get('rem:b8:16-21')?.length === 5
        && ledger.stock.get('rem:b8:0-5')?.length === 5,
        b8UnitsAfterB);

      station.mountCoupon({ couponId: couponBId, at: 29, fixture: 'press-1' });
      const expB = station.startExperiment({ couponId: couponBId, id: 'EXP-B', at: fixture.parameters.experimentAt });
      check('第二段试验在 experimentAt=30 开启且试样未破坏',
        expB.at === 30 && ledger.coupons.get(couponBId).status === 'mounted' && expB.destroyed === false);

      if (path === 'aliquots') {
        await advanceTo(31);
        const curveB = makeCrushCurve({ strength: 9.6, peakLoad: 11.8 });
        await inject('press', 'press', { coupon: couponBId, stage: 'crushed', ...curveB });
        await waitFor(() => ledger.qualifications.has(`q-${couponBId}`), 'B 破检依据出具');
      }
      // full 路径：cB 的真实压碎曲线留到中心失联期间到达（见下）。
    }

    // ---- 两份新用途需求 ----
    const d1 = procurement.createDemand({
      id: 'D1', title: '用途一：按最低连续长度接收整件或残件', policy: 'length', minClass: 'short',
      note: '接受长件（≥100）或合格残件短件（≥70），且材料覆盖完整',
    });
    const d2 = procurement.createDemand({
      id: 'D2', title: '用途二：跨换料腔分别留存可追破检结果', policy: 'trace', minClass: 'short',
      target: { mold: 'T1', cavity: 'b', transition: fixture.parameters.transition },
      note: 'b8 所在腔 b 横跨 [17,20) 换料带，两侧必须各有本腔直接破检',
    });
    answers.witness = procurement.answer('D1');
    answers.trace = procurement.answer('D2');
    log('demand', '两份需求已建立并生成首次覆盖应答', {
      d1Boardable: answers.witness.boardable.map((b) => b.unitId),
      d2TraceSatisfied: answers.trace.trace?.satisfied,
      d2Boardable: answers.trace.boardable.map((b) => b.unitId),
    });

    // ---- 各路径收尾 ----
    if (path === 'witness') {
      const rec = await procurement.receive({ opId: 'LIVE-b4-W', demandId: 'D1', unitId: 'b4' });
      check('见证路线下早期合格件 b4 可独立办理领取并实签', rec.signoff.unitId === 'b4');
      const finalD1 = procurement.answer('D1');
      const b8Blocked = finalD1.blocked.find((b) => b.unitId === 'b8');
      check('见证路线下未切的 b8 长件因腔 b 换料侧缺证而继续冻结（物理长度仍 110）',
        !!b8Blocked && ledger.stock.get('b8')?.status === 'available' && ledger.stock.get('b8').length === 110,
        b8Blocked?.reasons);
      answers.finalD1 = finalD1;
    }

    if (path === 'aliquots') {
      const a2 = procurement.answer('D2');
      check('两段破检后需求二跨换料两侧证据齐备', a2.trace.satisfied === true,
        { old: a2.trace.oldSide.map((x) => x.qualificationId), new: a2.trace.newSide.map((x) => x.qualificationId) });
      const r3 = a2.boardable.find((b) => b.unitId === 'rem:b8:32-110');
      check('R3=[32,110) 长 78 以“切样后短件”身份可上车，材料为 B2',
        !!r3 && r3.lengthClass === 'short' && r3.materials[0].batchIds.includes('B2'),
        r3?.materials);
      const rec = await procurement.receive({ opId: 'LIVE-R3-A', demandId: 'D2', unitId: 'rem:b8:32-110' });
      check('R3 经需求二办理领取并实签', rec.signoff.unitId === 'rem:b8:32-110');
      let denied = null;
      try { await procurement.receive({ opId: 'TRY-b7-A', demandId: 'D1', unitId: 'rem:b7:12-110' }); }
      catch (err) { denied = err; }
      check('冻结的 b7 残件被接收规则拒绝', denied?.code === 'NOT_ELIGIBLE', denied?.message);
      answers.finalD2 = procurement.answer('D2');
    }

    if (path === 'full') {
      // 采购端通过真实 HTTP 同步快照（失联前最后一次允许范围）
      await client.syncSnapshot(['D1', 'D2']);
      answerBeforeCurve = JSON.parse(JSON.stringify(client.snapshotCache.answers.D2));
      check('失联前快照：D2 尚缺腔 b 新侧直接曲线（cB 未压毁）', answerBeforeCurve.trace.satisfied === false);

      // b3：counter 已上报 taken，采购经 HTTP 办理实签（设备来件 → 采购签收闭环）
      const signB3 = await api('/api/procurement/sign', { pickupId: 'pickup:b3:0-101', opId: 'SIGN-b3-FULL' });
      check('counter 收货的 b3 经 HTTP 实签成功', signB3.status === 200 && signB3.json.signoff?.unitId === 'b3', signB3.json);

      // ===== 中心失联：关闭采购端可达的 HTTP 中心（台架与工位侧仍在运行） =====
      await center.stop();
      const healthDown = await fetch(`${center.url}/api/health`, { signal: AbortSignal.timeout(1200) })
        .then(() => false).catch(() => true);
      offline.healthDownDuringOutage = healthDown;
      check('中心 HTTP 不可达（模拟失联）', healthDown === true);

      // 采购仅凭先前快照允许范围确认装车 b4（早期独立合格件，离线也可办）
      let olReceipt = null;
      try {
        olReceipt = client.confirmOffline({ opId: 'OL-b4-001', demandId: 'D1', unitId: 'b4' });
        offline.accepted.push(olReceipt);
      } catch (err) {
        offline.rejected.push({ opId: 'OL-b4-001', code: err.code, message: err.message });
      }
      check('离线按先前允许范围确认 b4 装车并生成离线凭证',
        !!olReceipt && olReceipt.offline && olReceipt.unitId === 'b4' && Array.isArray(olReceipt.evidence),
        offline.rejected[0] ?? olReceipt);

      // 快照外的冻结件离线拒绝
      try {
        client.confirmOffline({ opId: 'OL-b7-try', demandId: 'D1', unitId: 'rem:b7:12-110' });
      } catch (err) {
        offline.rejected.push({ opId: 'OL-b7-try', code: err.code, message: err.message });
      }
      check('离线拒绝快照范围外的冻结 b7 残件',
        offline.rejected[0]?.code === 'OUT_OF_ALLOWED_SCOPE', offline.rejected);

      // 失联期间，压机 cB 的真实曲线晚到（经 press 设备通道 → 台账）
      await advanceTo(34);
      const curveB = makeCrushCurve({ strength: 9.6, peakLoad: 11.8 });
      await inject('press', 'press', { coupon: couponBId, stage: 'crushed', ...curveB });
      await waitFor(() => ledger.qualifications.has(`q-${couponBId}`), '失联期间 cB 曲线入账');
      const qB = ledger.qualifications.get(`q-${couponBId}`);
      check('晚到新曲线 cB 合格（9.6），出具腔 b 新侧直接依据 [20,110)',
        qB.passed && JSON.stringify(qB.scope) === '[20,110]' && qB.cutMark === 'CM-T1-b8-B-21-32');

      // 新曲线改变尚未同步交付部分的资格：D2 由缺证变为齐备
      const traceAfter = procurement.answer('D2').trace;
      check('恢复前台账已见新曲线改变跨换料需求资格（D2 satisfied）', traceAfter.satisfied === true
        && traceAfter.newSide.some((x) => x.qualificationId === `q-${couponBId}`));

      // ===== 中心恢复（同一端口、同一台账），重放离线 outbox =====
      await center.start();
      await waitUntil(() => fetch(`${center.url}/api/health`).then((r) => r.ok).catch(() => false),
        { label: '中心恢复健康检查', timeout: 4000 });
      const replay = await client.replayOutbox();
      offline.replay = replay;
      check('离线操作恢复后重放成功（b4 实签）',
        replay[0]?.ok === true && replay[0].result.signoff.unitId === 'b4', replay);

      // 同一 opId 再放一次：幂等，不产生第二次签收
      const dup = await api('/api/procurement/receive', { opId: 'OL-b4-001', demandId: 'D1', unitId: 'b4' });
      const b4Signoffs = [...ledger.signoffs.values()].filter((s) => s.unitId === 'b4');
      check('离线 opId 幂等：b4 只有一条实签，重复重放返回原凭证',
        dup.status === 201 && dup.json.signoff?.id === b4Signoffs[0]?.id && b4Signoffs.length === 1,
        { status: dup.status, signoff: dup.json?.signoff?.id, error: dup.json?.error, count: b4Signoffs.length });

      await client.syncSnapshot(['D1', 'D2']);
      answerAfterCurve = JSON.parse(JSON.stringify(client.snapshotCache.answers.D2));
      answers.reconnectD1 = procurement.answer('D1');
      answers.reconnectD2 = answerAfterCurve;
      const r3After = answerAfterCurve.boardable.find((b) => b.unitId === 'rem:b8:32-110');
      check('采购恢复后看到新曲线：R3 证据含 Q-B 且需求二可上车',
        !!r3After && r3After.evidence.includes(`q-${couponBId}`) && answerAfterCurve.trace.satisfied === true,
        { evidence: r3After?.evidence });

      // 恢复后采购正式办理 R3（活件、需求二）
      const r3Rec = await api('/api/procurement/receive', { opId: 'LIVE-R3-FULL', demandId: 'D2', unitId: 'rem:b8:32-110' });
      check('恢复后 R3 凭完整证据经需求二实签装车', r3Rec.status === 201 && r3Rec.json.signoff?.unitId === 'rem:b8:32-110', r3Rec.json?.error ?? r3Rec.json);

      // 已实签的 b4 不能用任何（晚到）数据再发一次
      const dupB4 = await api('/api/procurement/receive', { opId: 'DUP-b4-LATE', demandId: 'D1', unitId: 'b4' });
      check('已实签 b4 再次领取被拒（ALREADY_SIGNED，晚到数据不能再发）',
        dupB4.status === 409 && dupB4.json.error?.code === 'ALREADY_SIGNED', dupB4.json?.error);

      // 冻结件仍不可领
      const tryB7 = await api('/api/procurement/receive', { opId: 'TRY-b7-FULL', demandId: 'D2', unitId: 'rem:b7:12-110' });
      check('跨换料未覆盖的 b7 残件在终局仍被拒绝', tryB7.status === 422 && tryB7.json.error?.code === 'NOT_ELIGIBLE', tryB7.json?.error?.reasons);

      // 压毁物料不在库
      const crushedCoupons = [...ledger.coupons.values()].filter((c) => c.status === 'crushed').map((c) => c.id);
      const stockIds = new Set([...ledger.stock.values()].map((u) => u.id));
      check('已压毁试样（w2/A/B）均不在库存单元中',
        crushedCoupons.length === 3 && crushedCoupons.every((id) => !stockIds.has(id)), crushedCoupons);

      answers.finalD1 = procurement.answer('D1');
      answers.finalD2 = procurement.answer('D2');
    }

    // ---- 策略代价对照（纯几何 + 规则） ----
    const comparison = buildStrategyComparison(fixture.parameters);
    check('策略对照：见证路线保住 b8 完整 110；两段切样后最大可交残段仅 78 短件',
      comparison.witness.b8WholeLength === 110
      && comparison.aliquots.maxRemnantLength === 78
      && comparison.aliquots.maxClass === 'short', comparison);

    check('全程设备来件入库无解析/规则异常', ingestErrors.length === 0, ingestErrors);
    if (doAliquots) {
      check('台架命令日志记录了切分指令 ORDER-B',
        (await controller.commands()).some((c) => c.request?.id === 'ORDER-B-21-32'));
    } else {
      check('见证路线未向执行机构下发 b8 切分指令（长件保持完整）',
        !(await controller.commands()).some((c) => c.request?.id === 'ORDER-B-21-32'));
    }

    const ok = checks.every((c) => c.ok);
    const report = {
      ok, path,
      generatedAt: new Date().toISOString(),
      centerUrl: center.url,
      addresses: bench.addresses,
      logs,
      checks,
      ingestErrors,
      answers: serializeAnswers(answers),
      offline,
      diff: path === 'full' ? buildDiff(answerBeforeCurve, answerAfterCurve, couponBId) : null,
      strategyComparison: comparison,
      finalState: ledger.snapshot(),
      curves: ledger.fullResults().map((r) => ({
        id: r.id, couponId: r.couponId, strength: r.strength, passed: r.passed,
        peakLoad: r.peakLoad, load: r.load, head: r.head, at: r.at,
      })),
    };
    if (options.writeReport !== false) {
      await mkdir(join(ROOT, '.run'), { recursive: true });
      await writeFile(join(ROOT, '.run', `demo-report-${path}.json`), JSON.stringify(report, null, 2), 'utf8');
    }
    return report;
  } finally {
    if (options.keepAlive) {
      // 保留台架/中心与全部连接，供采购看板实时检视；信号到来时清理。
      const shutdown = async () => {
        for (const link of links.values()) await link.close().catch(() => {});
        controller.close();
        await center.stop().catch(() => {});
        await bench.close().catch(() => {});
        process.exit(0);
      };
      process.once('SIGINT', shutdown);
      process.once('SIGTERM', shutdown);
    } else {
      for (const link of links.values()) await link.close().catch(() => {});
      controller.close();
      await center.stop().catch(() => {});
      await bench.close().catch(() => {});
    }
  }
}

function serializeAnswers(answers) {
  const out = {};
  for (const [k, v] of Object.entries(answers)) out[k] = v ? JSON.parse(JSON.stringify(v)) : null;
  return out;
}

function buildDiff(before, after, couponBId) {
  if (!before || !after) return null;
  return {
    traceSatisfiedBefore: before.trace?.satisfied ?? null,
    traceSatisfiedAfter: after.trace?.satisfied ?? null,
    newSideAfter: after.trace?.newSide?.map((x) => x.qualificationId) ?? [],
    r3EvidenceBefore: before.boardable.find((b) => b.unitId === 'rem:b8:32-110')?.evidence ?? null,
    r3EvidenceAfter: after.boardable.find((b) => b.unitId === 'rem:b8:32-110')?.evidence ?? null,
    newQualification: couponBId ? `q-${couponBId}` : null,
    note: '失联期间到达的 cB 真实曲线在恢复后改变了需求二的覆盖状态与 R3 的证据链；已离线实签的 b4 不受影响。',
  };
}

/** 两种现场路线的几何/证据代价对照（不依赖运行台账）。 */
export function buildStrategyComparison(parameters) {
  const shape = parameters.shape ?? [0, 110];
  const transition = parameters.transition ?? [17, 20];
  const [shortMin, longMin] = [parameters.shortMin ?? 70, parameters.longMin ?? 100];
  const aliquots = parameters.aliquots ?? [[5, 16], [21, 32]];
  const remnants = subtractComponents(shape, aliquots);
  const lengths = remnants.map((iv) => iv[1] - iv[0]);
  const maxRemnantLength = Math.max(...lengths);
  return {
    transition,
    witness: {
      description: '独立见证件 w2（腔 a，长 12）做一份破检，覆盖已确定材料；不切 b8。',
      destroyedMaterial: [{ id: parameters.retainedWitness?.id, length: parameters.retainedWitness?.length }],
      b8RemainsWhole: true,
      b8WholeLength: shape[1] - shape[0],
      b8PhysicalClass: classifyLength(shape[1] - shape[0], { shortMin, longMin }),
      effect: '本轮长件 b8 物理完整、保持待交；但腔 b 横跨换料带的旧侧与不确定带仍无本腔直接证据，疑腔继续冻结。',
    },
    aliquots: {
      description: '从长件 b8 切下换料边界两侧两段 [5,16)/[21,32)，各装机破检。',
      cutSegments: aliquots.map((iv) => ({ interval: iv, length: iv[1] - iv[0] })),
      destroyedCouponLength: aliquots.reduce((sum, [a, b]) => sum + (b - a), 0),
      remnants: remnants.map((iv) => ({ interval: iv, length: iv[1] - iv[0], class: classifyLength(iv[1] - iv[0], { shortMin, longMin }) })),
      maxRemnantLength,
      maxClass: classifyLength(maxRemnantLength, { shortMin, longMin }),
      effect: '不可补回地损失 22 单位材料并压毁两个试样；换料两侧获得本腔直接可追结果，需求二可闭合；剩余最长连续段 78，只能供短件。',
    },
  };
}
