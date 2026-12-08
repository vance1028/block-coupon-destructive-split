// 领域通用：错误类型、标识、配置、夹具装载与压机曲线合成。
import { readFile } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { dirname, join } from 'node:path';

export const ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const DEFAULT_FIXTURE = join(ROOT, 'fixtures', 'scenario.json');

export class DomainError extends Error {
  constructor(code, message, details = {}) {
    super(message);
    this.name = 'DomainError';
    this.code = code;
    this.details = details;
  }
}

export const fail = (code, message, details) => {
  throw new DomainError(code, message, details);
};

let sequence = 0;
export function nid(prefix) {
  sequence += 1;
  return `${prefix}-${String(sequence).padStart(4, '0')}`;
}

/** 可重复的确定性后缀，便于把同一物理切痕映射到稳定 id。 */
export function intervalTag(interval) {
  return `${interval[0]}-${interval[1]}`;
}

/**
 * 长度等级：
 * - length >= longMin  -> 'long' 整件级长件
 * - length >= shortMin -> 'short' 短件（残件仍可交）
 * - 否则 -> 'scrap' 不可交
 */
export function classifyLength(length, { shortMin = 70, longMin = 100 } = {}) {
  if (length >= longMin) return 'long';
  if (length >= shortMin) return 'short';
  return 'scrap';
}

export const LENGTH_CLASS_LABEL = {
  long: '长件（≥longMin）',
  short: '短件（≥shortMin）',
  scrap: '不足最低连续长度',
};

export const CUT_ACTUAL_STAGES = new Set(['cut', 'actual', 'done', 'executed', 'cut-done', 'completed']);
export const CUT_REQUEST_STAGES = new Set(['requested', 'request', 'planned']);
export const PRESS_CRUSH_STAGES = new Set(['crushed', 'result', 'final', 'broken', 'complete']);

export async function loadFixture(path = DEFAULT_FIXTURE) {
  const raw = JSON.parse(await readFile(path, 'utf8'));
  return augmentFixture(raw);
}

/**
 * 原始夹具描述五台现场设备（旧模台/新测头/传感器/切分工位/收货计数）。
 * 压机在业务上是独立来源，台架本身允许任意设备注入任意 kind，
 * 这里补一个 line 模式的 press 端点，使真实压碎曲线也走真实协议通道。
 */
export function augmentFixture(raw) {
  const fixture = structuredClone(raw);
  fixture.parameters = {
    shortMin: 70,
    longMin: 100,
    sampleMin: 10,
    strengthMin: 8,
    ...(fixture.parameters ?? {}),
  };
  if (!fixture.devices.some((d) => d.id === 'press')) {
    fixture.devices.push({ id: 'press', mode: 'line', boot: 7, history: 24, receiptDepth: 2 });
  }
  return fixture;
}

/**
 * 合成一条真实形态的压碎曲线：load(kN) 随压头位置先升后降（峰值后断裂），
 * head(mm) 单调推进。strength(MPa) 由台架/压机按试样断面给出；
 * 未给 strength 时用峰值载荷的确定性代理换算。
 */
export function makeCrushCurve({ peakLoad = 11.5, strength, points = 16, endHead = 12 } = {}) {
  const load = [];
  const head = [];
  for (let i = 0; i < points; i += 1) {
    const t = i / (points - 1);
    head.push(Number((t * endHead).toFixed(2)));
    // 上升到 t≈0.68 的峰值，压碎后跌落至峰值的 ~32%。
    const shape = t <= 0.68
      ? Math.pow(t / 0.68, 0.85)
      : 1 - 0.68 * ((t - 0.68) / 0.32);
    const jitter = 1 + (i % 3 === 0 ? 0.012 : -0.008);
    load.push(Number((peakLoad * shape * jitter).toFixed(3)));
  }
  const peak = Math.max(...load);
  const resolvedStrength = strength ?? Number((peak / 1.2).toFixed(2));
  return { load, head, peakLoad: Number(peak.toFixed(3)), strength: resolvedStrength };
}

export function summarizeCurve(result) {
  if (!result || !Array.isArray(result.load)) return null;
  return {
    points: result.load.length,
    peakLoad: result.peakLoad ?? Math.max(...result.load),
    strength: result.strength ?? null,
    headStart: result.head?.[0] ?? null,
    headEnd: result.head?.[result.head.length - 1] ?? null,
  };
}
