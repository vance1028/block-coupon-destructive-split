# 再生砌块的破检取样与同批交付（本地 Node.js 项目）

再生砌块中试站从同一模具的不同型腔出件。外观合格不等于来自同一段混料：
本项目把 **实物批次登记 → 切分（真实切痕）→ 装机 → 压机真实破检曲线 →
按腔/按段/按批次的覆盖判定 → 采购需求应答 → 实际领取与实签 → 离线对账**
做成一个零第三方依赖的 Node.js 本地系统，并用仓库自带的本机合成台架
（[`tools/device.mjs`](tools/device.mjs)，协议见 [docs/terminals.md](docs/terminals.md)）
跑通“新一模”的完整剧本。

运行环境：Node.js **22.14.0**（见 `.nvmrc` / `package.json#engines`），无第三方依赖。

## 快速开始

```bash
npm test                 # 26 个 node:test 用例：台架协议、区间几何、规则引擎、HTTP、三路线端到端
npm run demo             # 跑 full 剧本（两条证据路线 + 失联/恢复 + 实签终局），终端打印中文报告
npm run showcase         # 同上但跑完后保持台架+中心运行，打印看板地址，可在浏览器检视完整数据（Ctrl+C 停）
npm run demo -- --path witness    # 只跑“独立见证件”路线
npm run demo -- --path aliquots   # 只跑“边界两段切样”路线
npm run demo:all         # 依次跑三条路线
npm run serve            # 启动合成台架 + 本地中心 HTTP + 采购看板（首行打印各端口与 center URL）
npm run fixture          # 仅启动原始五设备台架（既有契约，首行公布端口 JSON，Ctrl+C 停止）
```

也可以把中心接到**外部独立运行**的台架（对应仓库原有 `npm run fixture` 工作流）：

```bash
npm run fixture > /tmp/bench.log 2>&1 &   # 首行是地址 JSON
head -1 /tmp/bench.log > /tmp/bench-addresses.json
npm run connect -- --addresses /tmp/bench-addresses.json
# 用打印的 center URL 打开看板，或推进剧本：
curl -X POST http://127.0.0.1:<center端口>/api/bench/advance \
  -H 'content-type: application/json' -d '{"to":20}'
```

`npm run demo` 会在 `.run/demo-report-<path>.json` 写出完整结构化报告（含全部自检、
时间线、采购应答、离线重放、曲线与策略对照），全部规则自检通过时退出码为 0。

`npm run serve` 后浏览器打开它打印的 `center` 地址即是采购看板：可建立两份需求、
查看“哪些实物可上车 / 各代表什么材料 / 后续再领是否仍有完整长度”、查看切痕与
压机曲线（含悬停十字线与点表），并直接办理领取实签；台账页可查库存、证据链、
签收记录、批次换料与原始事件。也可以用 `curl` 调 `/api/*`，或用
`POST /api/bench/advance|inject` 驱动台架时钟与来件。

## 领域规则（实现中的硬不变量）

1. **按腔追溯**：合格依据只按 `(型腔, 位置段, 批次)` 生效。旧手工把当班破检记到
   整模上，会把没覆盖的腔也交出去——本系统中腔 `a` 的凭据永远不能覆盖腔 `b` 的段。
2. **换料不是确定接缝**：传感器给出换料带 `[17,20)`（位置单位）。工位登记换料时
   必须同时保留**两个仍可能夹带的批次** `B1/B2`；带内段挂双批次且标记 `ambiguous`。
   只有取样区间真正穿过换料带的破检才能覆盖不确定带；边界两侧的侧翼样品不覆盖带内。
3. **证据链四步齐备才出新合格依据**：相应腔段经
   **实际切取（`cut` stage=cut + 真实切痕 mark）→ 装机（mount）→ 开启试验
   （experiment started，`destroyed:false`）→ 压机终态压碎（`press` 带 coupon 标识、
   load/head 曲线、压头位置，强度达标）**。`stage=requested` 的切分请求、试验开启、
   收货来件都**不**表示试样已破坏；压机过程曲线只留档，终态 `crushed/result` 才核销。
4. **代表范围**：落在换料边界之外确定料带内的试样，其合格依据代表整条同腔连续料带
   （如 `[5,16)` 的试样代表腔 b 旧侧 `[0,17)`；`[21,32)` 代表新侧 `[20,110]`）。
   既有取样凭据 `sameCavityQualifiedRanges` 仅在“同腔 + 连续带 + 位于换料边界外”
   时可继承（`q-inh-a`、`q-inh-b`）。
5. **残件按真实剩余连续长度评估**：半开区间减法（[`src/intervals.mjs`](src/intervals.mjs)）
   重算切后连续段：`length ≥ longMin(100)` 为长件，`≥ shortMin(70)` 为短件，否则不可交。
   b8 切去 `[5,16)`、`[21,32)` 后残件为 `[0,5)=5`、`[16,21)=5`（含换料带）、
   `[32,110)=78`——最长只能供短件。
6. **物料终局**：已压毁试样状态 `crushed` 且永不进入库存；实物一经 `receive`
   （装车+实签）即 `signed` 离开可领库存，重复领取返回 `409 ALREADY_SIGNED`；
   晚到的合格曲线只追加证据，不能让已实签件再发一次。
7. **两份新用途**：
   - `D1 长度接收`（policy=`length`）：接受覆盖完整且连续长度达标的整件/残件短件；
   - `D2 跨换料追溯`（policy=`trace`，target=`{mold:T1,cavity:b,transition:[17,20]}`）：
     需求级要求换料**两侧各有本腔自己的直接破检结果**（`evaluateTraceCoverage`）。
   - 现场两条路线由剧本与 `buildStrategyComparison` 对照：**独立见证件 w2**
     （腔 a、长 12）一份破检覆盖已确定材料，b8 长件物理完整待交、疑腔继续冻结；
     或从长件 b8 切边界两侧两段各破检，以不可补回的 22 单位代价闭合 D2，
     剩余最长段 78 仅够短件。早期独立合格件 `b4`（T0 批次、完整既往链条）
     在任何路线、甚至中心失联时都始终可领。
8. **中心失联**：采购终端 [`OfflineProcurementClient`](src/procurement.mjs) 用最近一次
   `/api/state` + 需求应答快照，只放行快照 `boardable` 内的实物（范围外直接
   `OUT_OF_ALLOWED_SCOPE`），操作以稳定 `opId` 入本地 outbox（持久化到 `.run/`）；
   中心恢复后逐条重放，服务端按 `opId` 幂等，重复重放返回同一签收凭证。
   失联期间工位侧仍经台架收曲线；恢复后采购看到新曲线如何把未交付部分
   （如 R3 的 D2 资格）从缺证变为覆盖。

## 目录结构

```
src/
  intervals.mjs          半开区间、切除后残件分量、边界切分
  model.mjs              错误码、id、配置归一、夹具装载（补 press 端点）、压碎曲线合成
  coverage.mjs           材料分区、单元覆盖评估、需求级跨换料追溯、采购应答聚合
  ledger.mjs             唯一状态机：批次/换料/件/库存/切/试样/试验/曲线/依据/需求/领取/实签/幂等
  station.mjs            工位服务门面（含经设备协议下发切分指令）
  procurement.mjs        采购服务 + 离线缓存/outbox 客户端
  http.mjs               本地中心 HTTP JSON API + 看板托管
  scenario.mjs           台架端到端剧本（full/witness/aliquots）+ 策略代价对照
  cli.mjs                demo / serve 命令与中文报告渲染
  index.mjs              公共 API 导出
  devices/link.mjs        DeviceLink（line/binary/udp 真实协议、read 代次/gap、请求回执重试）
                         ControllerLink（advance/inject/offline/online/restart/commands）
public/index.html        采购看板（原生 JS + SVG 曲线悬停图 + 点表，深浅色）
tools/device.mjs         既有本机合成台架（未改动其契约）
fixtures/scenario.json   现场配置与原始来件（未改动）
test/                    既有台架协议测试 + 区间/规则/HTTP/三路线端到端测试
```

## HTTP API（`npm run serve`）

| 方法与路径 | 作用 |
| --- | --- |
| `GET /api/health`、`GET /api/state` | 健康；全量台账快照（含完整曲线） |
| `POST /api/station/batches` | 登记实物批次 |
| `POST /api/station/feed-change` | 登记换料不确定带（强制两个批次） |
| `POST /api/station/parts` | 登记/更新实物件（id、mold、cavity、band/shape、batchId） |
| `POST /api/station/inherited` | 装载既有按腔合格范围 `sameCavityQualifiedRanges` |
| `POST /api/station/cuts` | 切分来件：`stage=requested` 只登记；`stage=cut`+`mark` 落地切痕并重算残件 |
| `POST /api/station/mount`、`/experiments`、`/press` | 装机、开启试验（不破坏）、上报压碎曲线并出依据 |
| `POST /api/ingest/observation` | 直接喂入一条台架观测信封 |
| `POST /api/bench/advance`、`/inject`、`/control`、`GET /api/bench/commands` | 代理台架控制端 |
| `POST/GET /api/procurement/demands` | 建立/列出两份用途需求 |
| `GET/POST /api/procurement/answer` | 三问应答：可上车清单（材料/证据/切痕/曲线）、阻塞原因、后续完整长度 |
| `POST /api/procurement/pickups`、`/sign`、`/receive` | 确认装车、实签、领取并实签（`opId` 幂等） |
| `GET /api/procurement/pickups` | 领取与签收记录 |

错误响应统一为 `{error:{code,message,details}}`：未知资源 404；
`ALREADY_SIGNED/ALREADY_LOADED/CUT_CONFLICTS_DELIVERED` 409；
`NOT_ELIGIBLE/OUT_OF_ALLOWED_SCOPE/TWO_BATCHES_REQUIRED/NOT_MOUNTED/CUT_NOT_ACTUAL` 422；
其余参数错误 400；未预期错误 500。

## 设备协议对接要点

- 三种传输格式与 [`tools/device.mjs`](tools/device.mjs) 完全一致：line（JSON+`\n`）、
  binary（2 字节大端长度前缀）、UDP（每数据报一条 JSON，客户端先 `listen` 登记）。
- 观测信封 `{device,at,boot,seq,kind,body}`；请求带字符串 `id`，非查询请求的
  `received` 只表示来件已入设备近期记录，物理反馈以独立观测为准；重复 id 重放回执。
- `read` 带 `boot/after` 可按代次回读；设备重启 `boot+1`、seq 归零，旧代次读回
  `gap:true`；短缓存溢出也可能缺口。`DeviceLink` 会去重、跟踪 `lastSeq` 并上报 gap。
- 来件 kind：`eject`（mold/stroke/cavities/feedTicks，旧模台）、
  `position`（part/cavity/feedBand，新测头脱离位置与条带）、
  `transition`（mold/band，换料带）、`cut`（part/from/to/stage，半开区间长度差）、
  `receipt`（part/portion/phase，计数终端）、`press`（coupon/stage/load/head，独立压机）。
- `demo`/`serve` 会在原始五设备之外按同一台架补一个 `press`（line）端点，
  使压机曲线也走真实协议通道；`npm run fixture` 仍只发布夹具中的五台设备。

## 测试与验证

- `npm test`：26 个用例全绿，含仓库原有的两条台架格式/代次回读测试。
- `test/scenario.test.mjs` 直接驱动 `runScenario` 三条路线并断言全部自检与关键终局
  （离线放行/拒绝/重放、曲线前后 D2 状态、三条实签、压毁不在库、残件长度 78 等）。
- 所有脚本均为本地回环（`127.0.0.1`），不访问网络、不安装依赖；
  `.run/` 为运行产物目录（已 gitignore）。
