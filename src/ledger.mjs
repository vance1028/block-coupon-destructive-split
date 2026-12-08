// 本地中心台账：所有实物、批次、切分、试样、试验、破检曲线、合格依据、
// 需求、领取与实签的唯一状态机。所有变更追加领域事件，业务操作带 opId 幂等。

import { subtractComponents, intersects } from './intervals.mjs';
import {
  DomainError,
  CUT_ACTUAL_STAGES,
  CUT_REQUEST_STAGES,
  PRESS_CRUSH_STAGES,
  nid,
  intervalTag,
} from './model.mjs';
import { materialRegions, buildDemandAnswer } from './coverage.mjs';

const DEFAULT_CONFIG = {
  shortMin: 70,
  longMin: 100,
  sampleMin: 10,
  strengthMin: 8,
  transition: [17, 20],
};

export class Ledger {
  constructor(config = {}) {
    this.config = { ...DEFAULT_CONFIG, ...config };
    this.clock = 0;
    this.batches = new Map();
    this.zones = []; // 换料不确定带（至少保留两个可能夹带批次）
    this.cycles = new Map();
    this.parts = new Map();
    this.stock = new Map();
    this.cuts = new Map();
    this.coupons = new Map();
    this.experiments = new Map();
    this.results = new Map();
    this.qualifications = new Map();
    this.demands = new Map();
    this.pickups = new Map();
    this.signoffs = new Map();
    this.observations = [];
    this.events = [];
    this.opResults = new Map();
    this.observationKeys = new Set();
    this.gaps = [];
  }

  // ---------- 基础 ----------

  emit(type, payload = {}) {
    const event = { seq: this.events.length + 1, at: payload.at ?? this.clock, type, ...payload };
    this.events.push(event);
    return event;
  }

  setClock(at) {
    if (Number.isFinite(at) && at >= this.clock) this.clock = at;
  }

  async op(opId, fn) {
    if (opId && this.opResults.has(opId)) return this.opResults.get(opId);
    const result = await fn();
    if (opId) this.opResults.set(opId, result);
    return result;
  }

  recordGap(device, boot, info) {
    this.gaps.push({ at: this.clock, device, boot, info });
    this.emit('observation-gap', { device, boot, info });
  }

  // ---------- 批次与换料 ----------

  registerBatch(input) {
    const id = input.id ?? nid('B');
    if (this.batches.has(id) && input.upsert !== false) return this.batches.get(id);
    const batch = {
      id,
      label: input.label ?? id,
      bornAt: input.at ?? this.clock,
      origin: input.origin ?? 'workstation',
      note: input.note ?? '',
    };
    this.batches.set(id, batch);
    this.emit('batch-registered', { batch });
    return batch;
  }

  /**
   * 登记换料时刻的不确定带。配方明确：换料范围不是一条确定接缝，
   * 因此带内必须同时保留“仍可能夹带”的至少两个批次。
   */
  declareTransition(input) {
    const interval = input.band ?? input.interval;
    if (!Array.isArray(interval) || interval.length !== 2) {
      throw new DomainError('BAD_TRANSITION', '换料带必须是 [start,end) 区间');
    }
    const before = input.before ?? { id: `${input.mold}-OLD`, label: '换料前批次' };
    const after = input.after ?? { id: `${input.mold}-NEW`, label: '换料后批次' };
    this.registerBatch({ ...before, origin: input.source ?? 'feed-change', at: input.at });
    this.registerBatch({ ...after, origin: input.source ?? 'feed-change', at: input.at });
    if (before.id === after.id) {
      throw new DomainError('TWO_BATCHES_REQUIRED', '换料带必须保留两个不同的可能夹带批次');
    }
    const key = `${input.mold}:${interval[0]}-${interval[1]}`;
    let zone = this.zones.find((z) => z.key === key);
    if (!zone) {
      zone = {
        id: nid('Z'),
        key,
        mold: input.mold,
        interval: [...interval],
        units: input.units ?? 'position',
        batches: [before.id, after.id],
        ambiguous: true,
        definiteSeam: false,
        at: input.at ?? this.clock,
        source: input.source ?? 'workstation',
      };
      this.zones.push(zone);
      this.emit('feed-change-declared', { zone });
    } else {
      zone.batches = [before.id, after.id];
      zone.at = input.at ?? zone.at;
      this.emit('feed-change-updated', { zone });
    }
    return zone;
  }

  // ---------- 实物件与库存 ----------

  registerPart(input) {
    const band = input.band ?? input.shape ?? input.interval;
    if (!Array.isArray(band)) throw new DomainError('BAD_PART', '实物件缺少位置条带 band');
    const existing = this.parts.get(input.id);
    const part = {
      id: input.id,
      mold: input.mold ?? null,
      cavity: input.cavity ?? null,
      band: [...band],
      shape: [...(input.shape ?? band)],
      batchId: input.batchId ?? null,
      source: input.source ?? 'workstation',
      lineage: input.lineage ?? null,
      registeredAt: input.at ?? this.clock,
    };
    this.parts.set(part.id, part);
    if (!this.stock.has(part.id)) {
      this.stock.set(part.id, {
        id: part.id,
        partId: part.id,
        cavity: part.cavity,
        interval: [...part.shape],
        length: part.shape[1] - part.shape[0],
        status: 'available',
        createdAt: part.registeredAt,
        lineage: 'whole',
      });
      this.emit('part-registered', { part, unit: this.stock.get(part.id) });
    } else if (existing) {
      this.emit('part-updated', { part });
    }
    return part;
  }

  /** 装载既有（上一班/独立件）合格凭据，范围严格按腔与位置给出。 */
  loadInheritedQualifications(parameters, { mold = null, batchByCavity = {} } = {}) {
    const ranges = parameters.sameCavityQualifiedRanges ?? {};
    const loaded = [];
    for (const [cavity, range] of Object.entries(ranges)) {
      const scope = [range[0], range[1]]; // 半开区间约定
      const id = `q-inh-${cavity}`;
      const q = {
        id,
        kind: 'inherited',
        source: 'shift-sampling-record',
        mold,
        cavity,
        sampledInterval: scope,
        scope,
        exactScope: false,
        coversAmbiguity: false,
        batches: [batchByCavity[cavity] ?? `BATCH-${cavity}`],
        passed: true,
        strength: null,
        strengthMin: this.config.strengthMin,
        resultId: null,
        couponId: null,
        cutMark: `PRIOR-SAMPLE-${cavity}`,
        at: 0,
        note: '当班既有取样凭据；仅在同腔连续带且位于换料边界之外时可继承',
      };
      this.qualifications.set(id, q);
      loaded.push(q);
      this.emit('qualification-inherited', { qualification: q });
    }
    return loaded;
  }

  // ---------- 切分 ----------

  recordCutRequest(input) {
    const key = cutKey(input.partId, input.from, input.to);
    const existing = this.cuts.get(key);
    if (existing && CUT_ACTUAL_STAGES.has(existing.stage)) return existing;
    const cut = existing ?? {
      id: `cut:${key}`,
      key,
      partId: input.partId,
      from: input.from,
      to: input.to,
      interval: [input.from, input.to],
      length: input.to - input.from,
      stage: 'requested',
      mark: null,
      at: input.at ?? this.clock,
      device: input.device ?? null,
      couponId: null,
    };
    cut.stage = 'requested';
    cut.at = input.at ?? cut.at;
    if (input.device) cut.device = input.device;
    this.cuts.set(key, cut);
    this.emit('cut-requested', { cut });
    return cut;
  }

  /** 物理切取完成（真实切痕上报）：生成试样、按实际切痕重算残件。 */
  applyActualCut(input) {
    const key = cutKey(input.partId, input.from, input.to);
    const part = this.parts.get(input.partId);
    if (!part) throw new DomainError('UNKNOWN_PART', `未登记的实物件 ${input.partId}`, { partId: input.partId });
    if (input.to - input.from <= 0) throw new DomainError('BAD_CUT', '切分区间长度必须为正');

    // 切分不得作用于已经实签/装车的实物。
    for (const unit of this.stock.values()) {
      if (unit.partId !== input.partId) continue;
      if ((unit.status === 'signed' || unit.status === 'loaded') && intersects(unit.interval, [input.from, input.to])) {
        throw new DomainError('CUT_CONFLICTS_DELIVERED',
          `切痕 ${fmt([input.from, input.to])} 与已办理领取的实物 ${unit.id} ${fmt(unit.interval)} 相交`,
          { unitId: unit.id });
      }
    }

    const mark = input.mark ?? `CM-${input.partId}-${intervalTag([input.from, input.to])}`;
    const cut = this.cuts.get(key) ?? {
      id: `cut:${key}`, key, partId: input.partId, from: input.from, to: input.to,
      interval: [input.from, input.to], length: input.to - input.from,
    };
    Object.assign(cut, {
      stage: 'cut',
      mark,
      at: input.at ?? this.clock,
      device: input.device ?? cut.device ?? null,
      kerf: input.kerf ?? null,
    });
    this.cuts.set(key, cut);

    const couponId = input.couponId ?? `coupon:${input.partId}:${intervalTag([input.from, input.to])}`;
    let coupon = this.coupons.get(couponId);
    if (!coupon) {
      coupon = {
        id: couponId,
        partId: input.partId,
        cavity: part.cavity,
        mold: part.mold,
        interval: [input.from, input.to],
        length: input.to - input.from,
        cutId: key, // cuts Map 的键（cut 记录另有展示用 id `cut:<key>`）
        mark,
        status: 'cut', // 已实际切取，但尚未装机/破检
        mountedAt: null,
        experimentId: null,
        resultId: null,
        createdAt: cut.at,
      };
      this.coupons.set(couponId, coupon);
      cut.couponId = couponId;
      this.emit('coupon-cut', { coupon, cutMark: mark });
    }
    this.recomputeRemnants(input.partId);
    this.emit('cut-completed', { cut, coupon });
    return { cut, coupon };
  }

  /** 依据该件全部“已实际切取”区间，重算当前残件库存（确定性 id，保留终态单元）。 */
  recomputeRemnants(partId) {
    const part = this.parts.get(partId);
    const actual = [...this.cuts.values()]
      .filter((c) => c.partId === partId && CUT_ACTUAL_STAGES.has(c.stage))
      .map((c) => c.interval);
    const components = subtractComponents(part.shape, actual);
    const liveIds = new Set(components.map((iv) => `rem:${partId}:${intervalTag(iv)}`));

    for (const unit of this.stock.values()) {
      if (unit.partId !== partId) continue;
      if (unit.id === partId && unit.status === 'available') {
        unit.status = 'superseded'; // 整件已被切分取代
      } else if (unit.id.startsWith(`rem:${partId}:`) && !liveIds.has(unit.id)
        && unit.status === 'available') {
        unit.status = 'superseded';
      }
    }

    for (const interval of components) {
      const id = `rem:${partId}:${intervalTag(interval)}`;
      const existing = this.stock.get(id);
      if (existing) {
        existing.interval = interval;
        existing.length = interval[1] - interval[0];
        continue;
      }
      this.stock.set(id, {
        id,
        partId,
        cavity: part.cavity,
        interval: [...interval],
        length: interval[1] - interval[0],
        status: 'available',
        createdAt: this.clock,
        lineage: 'remnant',
        cutIntervals: actual.map((iv) => [...iv]),
      });
    }
    return components;
  }

  // ---------- 装机与试验 ----------

  mountCoupon(input) {
    const coupon = this.coupons.get(input.couponId);
    if (!coupon) throw new DomainError('UNKNOWN_COUPON', `未知试样 ${input.couponId}`);
    if (coupon.status === 'crushed') throw new DomainError('COUPON_CRUSHED', '试样已压毁，不能重复装机');
    coupon.status = 'mounted';
    coupon.mountedAt = input.at ?? this.clock;
    coupon.mountFixture = input.fixture ?? 'press-1';
    this.emit('coupon-mounted', { coupon });
    return coupon;
  }

  /** 启动新试验：只表示试验开启，绝不表示试样已破坏。 */
  startExperiment(input) {
    const coupon = this.coupons.get(input.couponId);
    if (!coupon) throw new DomainError('UNKNOWN_COUPON', `未知试样 ${input.couponId}`);
    if (!CUT_ACTUAL_STAGES.has(this.cuts.get(coupon.cutId)?.stage ?? '')) {
      throw new DomainError('CUT_NOT_ACTUAL', '试样对应的腔段尚未实际切取，不能启动破检');
    }
    const id = input.id ?? nid('EXP');
    const experiment = {
      id,
      couponId: coupon.id,
      at: input.at ?? this.clock,
      status: 'started', // started -> completed；启动本身不破坏试样
      destroyed: false,
      note: input.note ?? '',
    };
    this.experiments.set(id, experiment);
    coupon.experimentId = id;
    this.emit('experiment-started', { experiment, couponId: coupon.id, destroyed: false });
    return experiment;
  }

  // ---------- 压机真实来件 ----------

  /**
   * 接收压机独立上报：coupon 试样标识、load/head 曲线、压头位置。
   * 只有终态压碎报文才核销试样并出具覆盖依据；过程曲线只留档。
   */
  recordPress(input, sourceObs = null) {
    const coupon = this.coupons.get(input.coupon);
    if (!coupon) {
      this.emit('press-unknown-coupon', { input, sourceObs });
      throw new DomainError('UNKNOWN_COUPON', `压机曲线引用了未登记试样 ${input.coupon}`);
    }
    const stage = input.stage ?? 'crushed';
    const load = Array.isArray(input.load) ? input.load : [];
    const head = Array.isArray(input.head) ? input.head : [];
    const peakLoad = load.length ? Math.max(...load.map(Number)) : (input.peakLoad ?? null);
    const strength = typeof input.strength === 'number'
      ? input.strength
      : (peakLoad != null ? Number((peakLoad / 1.2).toFixed(2)) : null);
    const curve = {
      id: `press:${coupon.id}`,
      couponId: coupon.id,
      stage,
      at: input.at ?? sourceObs?.at ?? this.clock,
      load: load.map(Number),
      head: head.map(Number),
      peakLoad: peakLoad == null ? null : Number(peakLoad.toFixed(3)),
      strength,
      strengthMin: this.config.strengthMin,
      sampleLength: coupon.length,
      sampleMin: this.config.sampleMin,
      headPosition: input.headPosition ?? (head.length ? head[head.length - 1] : null),
      device: sourceObs?.device ?? input.device ?? 'press',
      boot: sourceObs?.boot ?? null,
      seq: sourceObs?.seq ?? null,
    };
    curve.curveSummary = {
      points: curve.load.length,
      peakLoad: curve.peakLoad,
      strength: curve.strength,
      headStart: curve.head[0] ?? null,
      headEnd: curve.head[curve.head.length - 1] ?? curve.headPosition,
    };

    if (!PRESS_CRUSH_STAGES.has(stage)) {
      this.results.set(curve.id, { ...curve, terminal: false });
      this.emit('press-curve-interim', { resultId: curve.id, couponId: coupon.id, stage });
      return { result: this.results.get(curve.id), qualification: null, destroyed: false };
    }

    // 终态压碎：同一试样只压毁一次（重复来件幂等返回）。
    const existing = this.results.get(curve.id);
    if (existing?.terminal) {
      return { result: existing, qualification: this.qualifications.get(`q-${coupon.id}`) ?? null, destroyed: true, replay: true };
    }

    if (coupon.status !== 'mounted') {
      throw new DomainError('NOT_MOUNTED',
        `试样 ${coupon.id} 当前状态 ${coupon.status}；必须先装机才能以真实压碎曲线核销`,
        { couponStatus: coupon.status });
    }
    const curveOk = load.length >= 2 && head.length >= 2;
    const lengthOk = coupon.length >= this.config.sampleMin;
    const strengthOk = strength != null && strength >= this.config.strengthMin;
    const passed = curveOk && lengthOk && strengthOk;
    const failureReason = !curveOk ? '曲线数据不足'
      : !lengthOk ? `试样长度 ${coupon.length} < 最小 ${this.config.sampleMin}`
      : !strengthOk ? `强度 ${strength} < 下限 ${this.config.strengthMin}` : null;

    curve.terminal = true;
    curve.passed = passed;
    curve.failureReason = failureReason;
    this.results.set(curve.id, curve);

    coupon.status = 'crushed'; // 已压毁物料不在库
    coupon.resultId = curve.id;
    const experiment = [...this.experiments.values()].find((e) => e.couponId === coupon.id && e.status === 'started');
    if (experiment) {
      experiment.status = 'completed';
      experiment.destroyed = true;
      experiment.completedAt = curve.at;
    }

    // 出具（或冻结）覆盖依据：范围 = 取样代表的同腔连续材料带。
    const part = this.parts.get(coupon.partId);
    const scopeInfo = representedScope(coupon, part, this.zones);
    const q = {
      id: `q-${coupon.id}`,
      kind: 'direct',
      source: 'press-crush',
      mold: coupon.mold,
      cavity: coupon.cavity,
      sampledInterval: [...coupon.interval],
      scope: scopeInfo.scope,
      exactScope: scopeInfo.exactScope,
      coversAmbiguity: scopeInfo.coversAmbiguity,
      batches: scopeInfo.batches,
      passed,
      strength,
      strengthMin: this.config.strengthMin,
      couponId: coupon.id,
      resultId: curve.id,
      cutMark: coupon.mark,
      chain: {
        cutId: coupon.cutId,
        cutMark: coupon.mark,
        cutAt: this.cuts.get(coupon.cutId)?.at ?? null,
        mountedAt: coupon.mountedAt,
        crushedAt: curve.at,
        curvePoints: curve.load.length,
      },
      failureReason,
      at: curve.at,
    };
    this.qualifications.set(q.id, q);
    this.emit(passed ? 'qualification-issued' : 'test-failed', { qualification: q, result: curve });
    return { result: curve, qualification: q, destroyed: true };
  }

  // ---------- 设备来件入库 ----------

  ingestObservation(obs) {
    const key = `${obs.device}:${obs.boot}:${obs.seq}`;
    if (this.observationKeys.has(key)) return { duplicate: true };
    this.observationKeys.add(key);
    this.observations.push(obs);
    this.setClock(obs.at);
    this.emit('observation', { observation: obs });
    switch (obs.kind) {
      case 'eject': return this.ingestEject(obs.body, obs);
      case 'position': return this.ingestPosition(obs.body, obs);
      case 'transition': return this.ingestTransition(obs.body, obs);
      case 'cut': return this.ingestCut(obs.body, obs);
      case 'receipt': return this.ingestReceipt(obs.body, obs);
      case 'press': return this.recordPress(obs.body, obs);
      default:
        this.emit('observation-note', { kind: obs.kind, body: obs.body, device: obs.device });
        return { noted: true };
    }
  }

  ingestEject(body, obs) {
    const cycle = {
      key: `${body.mold}:${body.stroke}`,
      mold: body.mold,
      stroke: body.stroke,
      cavities: [...(body.cavities ?? [])],
      feedTicks: [...(body.feedTicks ?? [])],
      at: obs.at,
      device: obs.device,
      boot: obs.boot,
      seq: obs.seq,
    };
    this.cycles.set(cycle.key, cycle);
    this.emit('mold-eject', { cycle });
    return { cycle };
  }

  ingestPosition(body, obs) {
    const part = this.registerPart({
      id: body.part,
      mold: this.latestMold(),
      cavity: body.cavity,
      band: body.feedBand,
      source: `device:${obs.device}:position`,
      at: obs.at,
    });
    this.emit('probe-position', { part, device: obs.device });
    return { part };
  }

  latestMold() {
    const cycles = [...this.cycles.values()].sort((a, b) => b.at - a.at);
    return cycles[0]?.mold ?? null;
  }

  ingestTransition(body, obs) {
    // 传感器只报告换料带；批次由工位登记（runner/API 随后 declareTransition 关联）。
    const zone = this.declareTransition({
      mold: body.mold,
      band: body.band,
      source: `device:${obs.device}:transition`,
      at: obs.at,
    });
    this.emit('transition-observed', { zone, device: obs.device });
    return { zone };
  }

  ingestCut(body, obs) {
    const isActual = CUT_ACTUAL_STAGES.has(body.stage ?? 'requested');
    if (isActual) {
      return this.applyActualCut({
        partId: body.part, from: body.from, to: body.to,
        mark: body.mark, kerf: body.kerf, stage: body.stage,
        at: obs.at, device: obs.device, couponId: body.couponId,
      });
    }
    const cut = this.recordCutRequest({
      partId: body.part, from: body.from, to: body.to,
      at: obs.at, device: obs.device,
    });
    return { cut };
  }

  ingestReceipt(body, obs) {
    const portion = body.portion ?? [0, 0];
    let unit = this.stock.get(body.part);
    if (!unit) {
      this.registerPart({
        id: body.part, mold: body.mold ?? null, cavity: body.cavity ?? null,
        band: portion, shape: portion, source: `device:${obs.device}:receipt`, at: obs.at,
      });
      unit = this.stock.get(body.part);
    }
    const opId = `device-receipt:${body.part}:${portion[0]}-${portion[1]}:${body.phase}`;
    const pickupId = `pickup:${body.part}:${portion[0]}-${portion[1]}`;
    let pickup = this.pickups.get(pickupId);
    if (!pickup) {
      pickup = {
        id: pickupId,
        opId,
        demandId: null,
        unitId: unit.id,
        partId: body.part,
        interval: portion,
        at: obs.at,
        via: 'device-receipt',
        device: obs.device,
        phase: body.phase ?? 'taken',
        status: body.phase === 'signed' ? 'signed' : 'loaded',
        offline: false,
      };
      this.pickups.set(pickupId, pickup);
      if (unit.status === 'available') unit.status = 'loaded';
      this.emit('receipt-pickup', { pickup });
      if (body.phase === 'signed') this.signPickup({ pickupId, opId: `${opId}:sign`, at: obs.at });
    }
    return { pickup };
  }

  // ---------- 采购需求与接收 ----------

  createDemand(input) {
    const id = input.id ?? nid('D');
    const demand = {
      id,
      title: input.title ?? id,
      policy: input.policy ?? 'length', // 'length'（接受长度达标的整件/残件）| 'trace'（跨换料腔分别可追）
      minClass: input.minClass ?? 'short', // 'short' 允许短件；'long' 仅长件
      target: input.target ?? null, // {mold, cavity, transition:[t0,t1]}
      createdAt: input.at ?? this.clock,
      note: input.note ?? '',
    };
    this.demands.set(id, demand);
    this.emit('demand-created', { demand });
    return demand;
  }

  /** 实际领取/确认装车：校验当前覆盖应答，占用实物。 */
  confirmLoad(input) {
    return this.op(input.opId, () => {
      const demand = this.demands.get(input.demandId);
      if (!demand) throw new DomainError('UNKNOWN_DEMAND', `未知需求 ${input.demandId}`);
      const unit = this.stock.get(input.unitId);
      if (!unit) throw new DomainError('UNKNOWN_UNIT', `未知实物 ${input.unitId}`);
      if (unit.status === 'signed') {
        throw new DomainError('ALREADY_SIGNED', `实物 ${unit.id} 已实签，不能再次领取/发运`, { unitId: unit.id });
      }
      if (unit.status === 'loaded') {
        const existing = [...this.pickups.values()].find((p) => p.unitId === unit.id && p.status === 'loaded');
        throw new DomainError('ALREADY_LOADED', `实物 ${unit.id} 已在领取流程中（${existing?.id ?? '?'}）`, { pickupId: existing?.id });
      }
      const answer = buildDemandAnswer(this, demand);
      const ok = answer.boardable.some((b) => b.unitId === unit.id);
      if (!ok) {
        const blocked = answer.blocked.find((b) => b.unitId === unit.id);
        throw new DomainError('NOT_ELIGIBLE', `实物 ${unit.id} 不满足需求 ${demand.id} 的接收条件`, {
          unitId: unit.id, reasons: blocked?.reasons ?? ['不在可上车清单'],
        });
      }
      const pickup = {
        id: input.pickupId ?? nid('P'),
        opId: input.opId ?? null,
        demandId: demand.id,
        unitId: unit.id,
        partId: unit.partId,
        interval: [...unit.interval],
        at: input.at ?? this.clock,
        via: input.via ?? 'live',
        offline: input.offline === true,
        cachedAt: input.cachedAt ?? null,
        status: 'loaded',
      };
      this.pickups.set(pickup.id, pickup);
      unit.status = 'loaded';
      this.emit('pickup-confirmed', { pickup });
      return pickup;
    });
  }

  /** 实签：采购对实际领取的实物签署接收凭证。 */
  signPickup(input) {
    return this.op(input.opId ?? `sign:${input.pickupId}`, () => {
      const pickup = this.pickups.get(input.pickupId);
      if (!pickup) throw new DomainError('UNKNOWN_PICKUP', `未知领取记录 ${input.pickupId}`);
      if (pickup.status === 'signed') {
        return { pickup, signoff: this.signoffs.get(`s:${pickup.id}`), replay: true };
      }
      const unit = this.stock.get(pickup.unitId);
      const signoff = {
        id: `s:${pickup.id}`,
        pickupId: pickup.id,
        opId: input.opId ?? `${pickup.id}:sign`,
        demandId: pickup.demandId,
        unitId: pickup.unitId,
        partId: pickup.partId,
        interval: pickup.interval,
        at: input.at ?? this.clock,
        via: pickup.via,
        offline: pickup.offline,
      };
      this.signoffs.set(signoff.id, signoff);
      pickup.status = 'signed';
      if (unit) unit.status = 'signed'; // 已实签实物永久离开可领库存
      this.emit('pickup-signed', { signoff });
      return { pickup, signoff };
    });
  }

  /** 领取并实签一次完成（采购端“办理接收”），opId 幂等，支持离线队列重放。 */
  receive(input) {
    return this.op(input.opId, async () => {
      const pickup = await this.confirmLoad({ ...input, opId: `${input.opId}:load` });
      const signed = await this.signPickup({ pickupId: pickup.id, opId: `${input.opId}:sign` });
      return { pickup, signoff: signed.signoff };
    });
  }

  // ---------- 快照 ----------

  snapshot() {
    return {
      clock: this.clock,
      config: { ...this.config },
      batches: [...this.batches.values()],
      zones: this.zones,
      cycles: [...this.cycles.values()],
      parts: [...this.parts.values()],
      stock: [...this.stock.values()],
      cuts: [...this.cuts.values()],
      coupons: [...this.coupons.values()],
      experiments: [...this.experiments.values()],
      results: [...this.results.values()],
      qualifications: [...this.qualifications.values()],
      demands: [...this.demands.values()],
      pickups: [...this.pickups.values()],
      signoffs: [...this.signoffs.values()],
      gaps: this.gaps,
      observationCount: this.observations.length,
      eventCount: this.events.length,
      recentEvents: this.events.slice(-40),
    };
  }

  /** 供报告使用的完整曲线（不做摘要裁剪）。 */
  fullResults() {
    return [...this.results.values()];
  }
}

function cutKey(partId, from, to) {
  return `${partId}:${from}-${to}`;
}

function fmt(iv) {
  return `[${iv[0]},${iv[1]})`;
}

/** 计算破检试样所代表的材料带范围。 */
export function representedScope(coupon, part, zones) {
  const regions = materialRegions(part ?? { shape: coupon.interval }, zones);
  const sample = coupon.interval;
  const crossing = regions.find((r) => r.ambiguous && intersects(r.interval, sample));
  if (crossing) {
    // 取样真正穿过换料不确定带：证据范围就是实际切取段，挂双批次。
    return { scope: [...sample], exactScope: true, coversAmbiguity: true, batches: [...crossing.batches] };
  }
  const mid = [(sample[0] + sample[1]) / 2];
  const region = regions.find((r) => r.interval[0] <= mid[0] && mid[0] < r.interval[1])
    ?? regions.find((r) => intersects(r.interval, sample));
  if (region && !region.ambiguous) {
    return { scope: [...region.interval], exactScope: false, coversAmbiguity: false, batches: [...region.batches] };
  }
  return { scope: [...sample], exactScope: true, coversAmbiguity: false, batches: [coupon.mold ? `BATCH-${coupon.cavity}` : 'BATCH'] };
}
