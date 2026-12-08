// 项目公共 API：领域台账、覆盖引擎、服务、设备客户端与端到端剧本。
export { Ledger } from './ledger.mjs';
export { Station } from './station.mjs';
export { Procurement, OfflineProcurementClient } from './procurement.mjs';
export { createCenter } from './http.mjs';
export { DeviceLink, ControllerLink, waitUntil, LinkError } from './devices/link.mjs';
export { runScenario, buildStrategyComparison } from './scenario.mjs';
export { buildDemandAnswer, evaluateUnit, evaluateTraceCoverage, materialSegments, materialRegions } from './coverage.mjs';
export {
  lengthOf, intersects, intersection, containsInterval, subtractComponents, splitAtBoundaries,
} from './intervals.mjs';
export {
  DomainError, classifyLength, loadFixture, augmentFixture, makeCrushCurve, DEFAULT_FIXTURE, ROOT,
} from './model.mjs';
