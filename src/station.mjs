// 工位端服务：登记实物批次/实物件、发起切分与试验、登记装机与破检结果，
// 并可把业务指令通过真实设备协议发给台架（物理反馈仍以设备来件为准）。

import { DomainError } from './model.mjs';

export class Station {
  constructor(ledger, { links = new Map() } = {}) {
    this.ledger = ledger;
    this.links = links; // deviceId -> DeviceLink
  }

  registerBatch(input) {
    return this.ledger.registerBatch(input);
  }

  declareFeedChange(input) {
    return this.ledger.declareTransition(input);
  }

  registerPart(input) {
    return this.ledger.registerPart(input);
  }

  loadInheritedParameters(parameters, options) {
    return this.ledger.loadInheritedQualifications(parameters, options);
  }

  /**
   * 登记一件“留存见证件”：它是此前已实际切取、带真实切痕的试样
   * （fixture.parameters.retainedWitness），此刻仍未装机、未破检。
   */
  registerRetainedWitness(witness) {
    const part = this.ledger.parts.get(witness.part);
    if (!part) throw new DomainError('UNKNOWN_PART', `见证件来源件 ${witness.part} 未登记`);
    const from = witness.from ?? 0;
    const to = witness.to ?? witness.length;
    const { coupon } = this.ledger.applyActualCut({
      partId: witness.part,
      from,
      to,
      mark: witness.mark ?? `CM-${witness.part}-WITNESS`,
      couponId: witness.id,
      at: witness.at ?? 0,
      device: 'retained',
    });
    return coupon;
  }

  /** 向现场设备下发切分指令（台架存 receipt、记 commands；物理切痕稍后以上报为准）。 */
  async issueCutOrder(deviceId, payload) {
    const link = this.links.get(deviceId);
    if (!link) throw new DomainError('NO_DEVICE_LINK', `没有设备 ${deviceId} 的活动连接`);
    const id = payload.opId ?? `cut-order-${payload.part}-${payload.from}-${payload.to}-${Date.now().toString(36)}`;
    const receipt = await link.request({ id, op: 'cut', stage: 'requested', ...payload });
    this.ledger.recordCutRequest({
      partId: payload.part, from: payload.from, to: payload.to,
      at: this.ledger.clock, device: deviceId,
    });
    return { id, receipt };
  }

  mountCoupon(input) {
    return this.ledger.mountCoupon(input);
  }

  startExperiment(input) {
    return this.ledger.startExperiment(input);
  }

  recordPress(input) {
    return this.ledger.recordPress(input);
  }
}
