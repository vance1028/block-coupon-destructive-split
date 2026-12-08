// 采购端服务与离线客户端。
// Procurement（中心侧）：需求、覆盖应答、实际领取/装车、实签。
// OfflineProcurementClient（采购终端侧）：中心不可达时使用最近一次快照中
// “先前允许的实物范围”确认装车，操作入本地 outbox，恢复后按 opId 幂等重放。

import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { buildDemandAnswer } from './coverage.mjs';
import { DomainError } from './model.mjs';

export class Procurement {
  constructor(ledger) {
    this.ledger = ledger;
  }

  createDemand(input) {
    return this.ledger.createDemand(input);
  }

  listDemands() {
    return [...this.ledger.demands.values()];
  }

  answer(demandId) {
    const demand = this.ledger.demands.get(demandId);
    if (!demand) throw new DomainError('UNKNOWN_DEMAND', `未知需求 ${demandId}`);
    return buildDemandAnswer(this.ledger, demand);
  }

  confirmLoad(input) {
    return this.ledger.confirmLoad(input);
  }

  signPickup(input) {
    return this.ledger.signPickup(input);
  }

  receive(input) {
    return this.ledger.receive(input);
  }

  listPickups() {
    return [...this.ledger.pickups.values()];
  }

  listSignoffs() {
    return [...this.ledger.signoffs.values()];
  }
}

/**
 * 采购终端：通过 HTTP 访问中心；断链时用缓存快照放行“先前允许范围”内的领取，
 * 其余一律拒绝（不能凭印象上车）。所有离线操作带稳定 opId，重放幂等。
 */
export class OfflineProcurementClient {
  constructor({ baseUrl, cacheFile = null, fetchImpl = globalThis.fetch } = {}) {
    if (!baseUrl) throw new Error('OfflineProcurementClient 需要 baseUrl');
    this.baseUrl = baseUrl.replace(/\/$/, '');
    this.fetch = fetchImpl;
    this.cacheFile = cacheFile;
    this.snapshotCache = null;
    this.outbox = [];
    this.online = true;
  }

  async syncSnapshot(demandIds = []) {
    const [stateRes, ...answerRes] = await Promise.all([
      this.fetch(`${this.baseUrl}/api/state`),
      ...demandIds.map((id) => this.fetch(`${this.baseUrl}/api/procurement/answer?demandId=${encodeURIComponent(id)}`)),
    ]);
    if (!stateRes.ok) throw new Error(`中心状态获取失败 ${stateRes.status}`);
    const state = await stateRes.json();
    const answers = {};
    for (let i = 0; i < demandIds.length; i += 1) {
      const res = answerRes[i];
      if (res.ok) answers[demandIds[i]] = await res.json();
    }
    this.snapshotCache = { at: new Date().toISOString(), state, answers };
    this.online = true;
    if (this.cacheFile) await this.#persist();
    return this.snapshotCache;
  }

  /** 中心不可达时调用：仅允许缓存应答中 boardable 的实物。 */
  confirmOffline({ opId, demandId, unitId }) {
    if (!this.snapshotCache) {
      throw new DomainError('NO_CACHE', '尚无中心快照，不能离线确认装车');
    }
    const answer = this.snapshotCache.answers[demandId];
    if (!answer) {
      throw new DomainError('OFFLINE_DEMAND_UNKNOWN', `离线快照中没有需求 ${demandId} 的覆盖应答`);
    }
    const item = answer.boardable.find((b) => b.unitId === unitId);
    if (!item) {
      const blocked = answer.blocked.find((b) => b.unitId === unitId);
      throw new DomainError(
        'OUT_OF_ALLOWED_SCOPE',
        `离线拒绝：${unitId} 不在先前允许的装车范围（${blocked?.reasons?.join('；') ?? '缓存应答未放行'}）`,
        { unitId, demandId, cachedAt: this.snapshotCache.at },
      );
    }
    const receipt = {
      id: opId,
      opId,
      demandId,
      unitId,
      material: item.materials,
      evidence: item.evidence,
      cutMarks: item.cutMarks,
      offline: true,
      confirmedAt: new Date().toISOString(),
      cachedAt: this.snapshotCache.at,
      status: 'offline-confirmed-pending-sync',
    };
    this.outbox.push({ opId, kind: 'receive', payload: { opId, demandId, unitId, via: 'offline', offline: true, cachedAt: this.snapshotCache.at } });
    return receipt;
  }

  /** 中心恢复后重放本地 outbox；逐条返回结果，冲突（如已实签）如实记录。 */
  async replayOutbox() {
    const results = [];
    const remaining = [];
    for (const op of this.outbox) {
      try {
        const res = await this.fetch(`${this.baseUrl}/api/procurement/receive`, {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify(op.payload),
        });
        const json = await res.json().catch(() => ({}));
        if (!res.ok) {
          results.push({ opId: op.opId, ok: false, status: res.status, error: json.error ?? json });
          // 4xx 业务冲突不必重试；网络错误保留。
          if (res.status >= 500 || res.status === 0) remaining.push(op);
        } else {
          results.push({ opId: op.opId, ok: true, result: json });
        }
      } catch (err) {
        results.push({ opId: op.opId, ok: false, networkError: err.message });
        remaining.push(op);
      }
    }
    this.outbox = remaining;
    if (this.cacheFile) await this.#persist();
    return results;
  }

  async #persist() {
    try {
      await mkdir(join(this.cacheFile, '..'), { recursive: true });
      await writeFile(this.cacheFile, JSON.stringify({
        snapshotCache: this.snapshotCache,
        outbox: this.outbox,
      }, null, 2), 'utf8');
    } catch { /* 缓存落盘失败不影响内存流程 */ }
  }

  static async restore({ baseUrl, cacheFile }) {
    const client = new OfflineProcurementClient({ baseUrl, cacheFile });
    try {
      const raw = JSON.parse(await readFile(cacheFile, 'utf8'));
      client.snapshotCache = raw.snapshotCache ?? null;
      client.outbox = raw.outbox ?? [];
    } catch { /* 无缓存文件则全新开始 */ }
    return client;
  }
}
