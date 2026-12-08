// 覆盖范围引擎：把“实际切取 → 装机 → 真实破检 → 结果覆盖”的证据链
// 归并为按腔、按位置段、按批次的合格覆盖判断。
//
// 核心不变量：
// 1. 合格依据只按 (cavity, 位置范围, 批次) 生效，绝不从整模/别的腔继承。
// 2. 换料不确定带 [t0,t1) 不是确定接缝；落在带内的段同时挂两个候选批次，
//    只有取样区间真正穿过该带的破检才能覆盖它。
// 3. 换料边界之外的同腔连续带，可以继承“该带取样”的既有合格凭据
//    （fixture.parameters.sameCavityQualifiedRanges 与 docs/terminals.md）。
// 4. 不合格曲线会让其代表范围进入 frozen；已实签实物的状态不被晚到数据改变。

import { containsInterval, intersection, intersects, lengthOf } from './intervals.mjs';
import { classifyLength } from './model.mjs';

function fmt(iv) {
  return `[${iv[0]},${iv[1]})`;
}

/**
 * 按换料带把件的坐标域切成材料大区：
 * 换料带之前 = 换料前批次（确定）；带内 = 两个可能夹带批次（不确定）；
 * 带之后 = 换料后批次（确定）。无换料带的件返回其登记单一批次的整域。
 */
export function materialRegions(part, transitionZones) {
  const domain = part.shape ?? part.band ?? [0, 0];
  const fallbackBatch = part.batchId ?? `BATCH-${part.id}`;
  const transitions = (transitionZones ?? [])
    .filter((z) => z.mold === part.mold && intersects(z.interval, domain))
    .sort((a, b) => a.interval[0] - b.interval[0]);

  if (transitions.length === 0) {
    return [{ interval: [...domain], batches: [fallbackBatch], ambiguous: false }];
  }

  const regions = [];
  let cursor = domain[0];
  for (const zone of transitions) {
    const [t0, t1] = zone.interval;
    if (t0 > cursor) {
      regions.push({ interval: [cursor, Math.min(t0, domain[1])], batches: [zone.batches[0]], ambiguous: false, zoneId: zone.id });
    }
    const bandStart = Math.max(t0, domain[0]);
    const bandEnd = Math.min(t1, domain[1]);
    if (bandEnd > bandStart) {
      regions.push({ interval: [bandStart, bandEnd], batches: [...zone.batches], ambiguous: true, zoneId: zone.id });
    }
    cursor = Math.max(cursor, bandEnd);
  }
  const lastZone = transitions[transitions.length - 1];
  if (cursor < domain[1]) {
    regions.push({ interval: [cursor, domain[1]], batches: [lastZone.batches[lastZone.batches.length - 1]], ambiguous: false, zoneId: lastZone.id });
  }
  return regions;
}

/** 把一个库存单元的连续区间裁剪到材料大区，得到逐材料段。 */
export function materialSegments(unit, part, transitionZones) {
  const regions = materialRegions(part, transitionZones);
  const out = [];
  for (const region of regions) {
    const clipped = intersection(region.interval, unit.interval);
    if (clipped) {
      out.push({ interval: clipped, batches: region.batches, ambiguous: region.ambiguous, zoneId: region.zoneId });
    }
  }
  return out;
}

/** 评估一个库存实物单元的覆盖状态与逐段证据。 */
export function evaluateUnit(ledger, unit) {
  const part = ledger.parts.get(unit.partId)
    ?? { id: unit.partId, shape: unit.interval, cavity: unit.cavity };
  const segments = materialSegments(unit, part, ledger.zones);

  const evaluatedSegments = segments.map((seg) => {
    const evidence = [];
    const blockers = [];
    for (const q of ledger.qualifications.values()) {
      if (q.cavity !== unit.cavity) continue; // 按腔追溯：跨腔凭据一律无效
      // 型腔编号依附于模具：不同模具的同号腔之间凭据也不得转移。
      if (q.mold && part.mold && q.mold !== part.mold) continue;
      if (!containsInterval(q.scope, seg.interval) && !(q.exactScope === true && intersects(q.scope, seg.interval))) {
        continue;
      }
      if (seg.ambiguous && q.coversAmbiguity !== true) continue; // 侧翼取样不覆盖不确定带
      // 批次归属必须相容（不确定带段要求凭据挂有同一批候选）。
      if (Array.isArray(q.batches) && q.batches.length > 0 && !q.batches.some((b) => seg.batches.includes(b))) continue;
      const entry = {
        qualificationId: q.id,
        kind: q.kind,
        source: q.source,
        cavity: q.cavity,
        scope: q.scope,
        sampledInterval: q.sampledInterval ?? null,
        batches: q.batches,
        resultId: q.resultId ?? null,
        couponId: q.couponId ?? null,
        cutMark: q.cutMark ?? null,
        strength: q.strength ?? null,
        strengthMin: q.strengthMin ?? null,
        passed: q.passed,
        at: q.at,
      };
      if (q.passed) evidence.push(entry);
      else blockers.push({ ...entry, reason: q.failureReason ?? '破检结果不合格' });
    }

    let state = 'uncovered';
    if (blockers.length > 0) state = 'frozen';
    else if (evidence.length > 0) state = 'covered';
    return { ...seg, state, evidence, blockers };
  });

  const states = evaluatedSegments.map((s) => s.state);
  let coverageState = 'covered';
  if (states.includes('frozen')) coverageState = 'frozen';
  else if (states.every((state) => state === 'covered')) coverageState = 'covered';
  else if (states.some((state) => state === 'covered')) coverageState = 'partial';
  else coverageState = 'uncovered';

  return {
    unitId: unit.id,
    partId: unit.partId,
    cavity: unit.cavity,
    interval: unit.interval,
    length: unit.length,
    lengthClass: classifyLength(unit.length, ledger.config),
    status: unit.status,
    materials: evaluatedSegments.map(({ interval, batches, ambiguous }) => ({ interval, batches, ambiguous })),
    segments: evaluatedSegments,
    coverageState,
  };
}

/** 需求级别的跨换料追溯证据检查（针对指定 mold/cavity，两侧都要有本腔直接结果）。 */
export function evaluateTraceCoverage(ledger, target) {
  if (!target) return { required: false, satisfied: true, sides: {} };
  const { mold, cavity, transition } = target;
  const t0 = transition[0];
  const t1 = transition[1];
  const direct = [...ledger.qualifications.values()].filter(
    (q) => q.kind === 'direct' && q.passed && q.cavity === cavity && q.mold === mold,
  );
  const sideOf = (q) => {
    const sample = q.sampledInterval ?? q.scope;
    if (sample[1] <= t0) return 'old';
    if (sample[0] >= t1) return 'new';
    return 'cross';
  };
  const oldSide = direct.filter((q) => sideOf(q) === 'old');
  const newSide = direct.filter((q) => sideOf(q) === 'new');
  const crossing = direct.filter((q) => sideOf(q) === 'cross');
  const summarize = (list) => list.map((q) => ({
    qualificationId: q.id,
    sampledInterval: q.sampledInterval ?? q.scope,
    scope: q.scope,
    couponId: q.couponId,
    cutMark: q.cutMark,
    strength: q.strength,
    resultId: q.resultId,
  }));
  const satisfied = oldSide.length > 0 && newSide.length > 0;
  return {
    required: true,
    satisfied,
    target: { mold, cavity, transition },
    oldSide: summarize(oldSide),
    newSide: summarize(newSide),
    crossingSamples: summarize(crossing),
    note: satisfied
      ? '换料两侧腔段均有经实际切取、装机、破检的独立可追结果'
      : '跨换料腔至少一侧尚缺本腔自己的直接破检结果（整模记录不得顶替）',
  };
}

/** 汇总一次采购需求的应答。 */
export function buildDemandAnswer(ledger, demand) {
  const evaluations = [...ledger.stock.values()]
    .filter((u) => u.status !== 'superseded')
    .map((u) => evaluateUnit(ledger, u));

  const trace = demand.policy === 'trace' && demand.target
    ? evaluateTraceCoverage(ledger, demand.target)
    : null;

  const boardable = [];
  const blocked = [];
  for (const ev of evaluations) {
    const reasons = [];
    if (ev.status !== 'available') {
      reasons.push(`实物状态为 ${ev.status}，不在可领库存`);
    }
    if (ev.lengthClass === 'scrap') {
      reasons.push(`连续长度 ${ev.length} 低于短件下限 ${ledger.config.shortMin}`);
    } else if (demand.minClass === 'long' && ev.lengthClass !== 'long') {
      reasons.push(`连续长度 ${ev.length} 未达长件下限 ${ledger.config.longMin}`);
    }
    if (ev.coverageState !== 'covered') {
      const bad = ev.segments.filter((s) => s.state !== 'covered');
      reasons.push(`覆盖状态 ${ev.coverageState}：${bad
        .map((s) => `段${fmt(s.interval)} ${s.state}${s.blockers.length ? `（${s.blockers[0].reason}）` : ''}`)
        .join('；')}`);
    }
    if (demand.policy === 'trace' && trace && !trace.satisfied) {
      reasons.push('需求二要求的跨换料两侧分别破检证据尚未齐备');
    }
    const canBoard = reasons.length === 0;
    if (canBoard) boardable.push(summarizeBoardable(ev, ledger));
    else blocked.push({
      unitId: ev.unitId,
      partId: ev.partId,
      cavity: ev.cavity,
      interval: ev.interval,
      length: ev.length,
      lengthClass: ev.lengthClass,
      coverageState: ev.coverageState,
      reasons,
    });
  }

  return {
    demand: { ...demand },
    clock: ledger.clock,
    generatedAt: new Date().toISOString(),
    trace,
    boardable,
    blocked,
    laterPickup: evaluations
      .filter((ev) => ev.status === 'available')
      .map((ev) => ({
        unitId: ev.unitId,
        partId: ev.partId,
        cavity: ev.cavity,
        interval: ev.interval,
        remainingContinuousLength: ev.length,
        lengthClass: ev.lengthClass,
        hasFullLongLength: ev.length >= ledger.config.longMin,
        coverageState: ev.coverageState,
        note: ev.length >= ledger.config.longMin
          ? '当前仍具完整长件长度；若再切样，按切后实际连续长度重估'
          : `当前连续长度仅够${ev.lengthClass === 'short' ? '短件' : '报废'}（阈值 long=${ledger.config.longMin}/short=${ledger.config.shortMin}）`,
      })),
  };
}

function summarizeBoardable(ev, ledger) {
  const evidenceIds = new Set();
  const curves = [];
  const cutMarks = new Set();
  for (const seg of ev.segments) {
    for (const e of seg.evidence) {
      evidenceIds.add(e.qualificationId);
      if (e.cutMark) cutMarks.add(e.cutMark);
      if (e.resultId) {
        const r = ledger.results.get(e.resultId);
        if (r) curves.push({ resultId: r.id, couponId: r.couponId, summary: r.curveSummary });
      }
    }
  }
  return {
    unitId: ev.unitId,
    partId: ev.partId,
    cavity: ev.cavity,
    interval: ev.interval,
    length: ev.length,
    lengthClass: ev.lengthClass,
    boardClass: ev.lengthClass === 'long' ? '整件长件' : '切样后合格残件（短件）',
    materials: ev.materials.map((m) => ({
      interval: m.interval,
      ambiguous: m.ambiguous,
      batchIds: m.batches,
      batches: m.batches.map((id) => ledger.batches.get(id)?.label ?? id),
    })),
    coverageState: ev.coverageState,
    evidence: [...evidenceIds],
    cutMarks: [...cutMarks],
    curves,
    canBoard: true,
  };
}
