#!/usr/bin/env node
// 命令行入口：
//   node src/cli.mjs demo [--path full|witness|aliquots] [--json] [--fixture path]
//   node src/cli.mjs serve [--fixture path] [--port n]
// demo 会在进程内启动本机合成台架并跑完端到端剧本；serve 启动台架 + 本地中心 HTTP。

import { runScenario } from './scenario.mjs';
import { loadFixture } from './model.mjs';
import { openBench } from '../tools/device.mjs';
import { DeviceLink, ControllerLink } from './devices/link.mjs';
import { Ledger } from './ledger.mjs';
import { Station } from './station.mjs';
import { Procurement } from './procurement.mjs';
import { createCenter } from './http.mjs';
import { readFile } from 'node:fs/promises';

function parseArgs(argv) {
  const args = { _: [] };
  for (let i = 0; i < argv.length; i += 1) {
    const token = argv[i];
    if (token.startsWith('--')) {
      const key = token.slice(2);
      const next = argv[i + 1];
      if (next === undefined || next.startsWith('--')) args[key] = true;
      else { args[key] = next; i += 1; }
    } else args._.push(token);
  }
  return args;
}

const line = (s = '') => process.stdout.write(`${s}\n`);
const hr = (ch = '─', n = 72) => line(ch.repeat(n));

function renderAnswer(title, answer) {
  if (!answer) return;
  hr();
  line(`◆ ${title}（需求 ${answer.demand.id}：${answer.demand.title}）`);
  if (answer.trace) {
    line(`  跨换料追溯：${answer.trace.satisfied ? '✔ 两侧本腔直接破检齐备' : '✘ 证据未齐备'}`);
    for (const side of ['oldSide', 'newSide']) {
      const items = answer.trace[side] ?? [];
      line(`    ${side === 'oldSide' ? '换料前侧' : '换料后侧'}：${items.length ? items.map((x) => `${x.qualificationId}@${JSON.stringify(x.sampledInterval)} 强度${x.strength} 切痕${x.cutMark}`).join('；') : '（无）'}`);
    }
  }
  line(`  可上车实物 ${answer.boardable.length} 件：`);
  for (const b of answer.boardable) {
    line(`    ✔ ${b.unitId} [${b.interval[0]},${b.interval[1]}) 长${b.length}（${b.boardClass}）腔${b.cavity}`);
    for (const m of b.materials) {
      line(`        材料 ${JSON.stringify(m.interval)} ${m.ambiguous ? '【换料不确定带·双批次夹带】' : ''}：${m.batches.join(' / ')}`);
    }
    line(`        证据：${b.evidence.join(', ')}；切痕：${b.cutMarks.join(', ')}；曲线：${b.curves.map((c) => `${c.resultId}(强度${c.summary.strength},${c.summary.points}点)`).join(', ') || '无'}`);
  }
  line(`  不可上车 ${answer.blocked.length} 项：`);
  for (const b of answer.blocked) {
    line(`    ✘ ${b.unitId} [${b.interval[0]},${b.interval[1]}) 长${b.length}（${b.lengthClass}）覆盖=${b.coverageState}`);
    for (const reason of b.reasons) line(`        - ${reason}`);
  }
  line('  后续再领的完整长度：');
  for (const p of answer.laterPickup) {
    const classLabel = { long: '长件', short: '短件', scrap: '碎屑' }[p.lengthClass] ?? p.lengthClass;
    line(`    · ${p.unitId}：当前连续长度 ${p.remainingContinuousLength}（${classLabel}）${p.hasFullLongLength ? '，仍具完整长件长度' : '，已非完整长件'}`);
  }
}

export function renderReport(report) {
  hr('=');
  line('再生砌块 · 本地取样 / 破检 / 采购接收 —— 合成台架端到端报告');
  line(`剧本路径：${report.path}    生成时间：${report.generatedAt}`);
  hr('=');
  line('【现场时间线】');
  for (const e of report.logs) {
    line(`  t=${String(e.at).padStart(3)} [${e.phase}] ${e.action}`);
    if (e.detail && Object.keys(e.detail).length) {
      const detail = typeof e.detail === 'string' ? e.detail : JSON.stringify(e.detail, null, 0);
      line(`        ${detail.length > 400 ? `${detail.slice(0, 400)}…` : detail}`);
    }
  }

  line('');
  line('【规则自检】');
  for (const c of report.checks) {
    line(`  ${c.ok ? '✔' : '✘'} ${c.name}${c.ok ? '' : `  → ${c.detail}`}`);
  }

  if (report.path === 'full') {
    line('');
    line('【中心失联 / 离线采购 / 恢复对账】');
    line(`  失联期健康探测失败：${report.offline.healthDownDuringOutage ? '是（HTTP 不可达）' : '否'}`);
    for (const r of report.offline.accepted) {
      line(`  离线放行：${r.unitId}（op=${r.opId}）凭证 ${r.id}，证据 ${r.evidence.join(',')}`);
    }
    for (const r of report.offline.rejected) {
      line(`  离线拒绝：${r.opId} → ${r.code}：${r.message}`);
    }
    for (const r of report.offline.replay) {
      line(`  重放：${r.opId} ${r.ok ? `成功 → 实签 ${r.result?.signoff?.id ?? ''}` : `失败 ${JSON.stringify(r.error ?? r.networkError)}`}`);
    }
    if (report.diff) {
      line(`  曲线对账：D2 追溯 ${report.diff.traceSatisfiedBefore ? '已齐备' : '未齐备'} → ${report.diff.traceSatisfiedAfter ? '已齐备' : '未齐备'}`);
      line(`    新依据：${report.diff.newQualification}；R3 证据 ${JSON.stringify(report.diff.r3EvidenceBefore)} → ${JSON.stringify(report.diff.r3EvidenceAfter)}`);
      line(`    ${report.diff.note}`);
    }
  }

  line('');
  line('【两种现场路线代价对照】');
  const cmp = report.strategyComparison;
  line(`  见证路线：${cmp.witness.description}`);
  line(`    b8 保持完整长度 ${cmp.witness.b8WholeLength}（${cmp.witness.b8PhysicalClass}）；代价仅 w2 压毁 ${cmp.witness.destroyedMaterial[0]?.length ?? 12}；${cmp.witness.effect}`);
  line(`  两段切样路线：${cmp.aliquots.description}`);
  line(`    切除 ${cmp.aliquots.destroyedCouponLength} 单位；残件：${cmp.aliquots.remnants.map((r) => `${r.interval.join('-')}=${r.length}(${r.class})`).join('，')}`);
  line(`    最大可交连续段 ${cmp.aliquots.maxRemnantLength} → ${cmp.aliquots.maxClass}；${cmp.aliquots.effect}`);

  if (report.path === 'full') {
    renderAnswer('采购应答 · 需求一（首次应答，签收前）', report.answers.witness);
    renderAnswer('采购应答 · 需求二（失联期间新曲线对账后）', report.answers.reconnectD2 ?? report.answers.trace);
    line('  终局实签：b3（counter 收货来件→HTTP 签收）、b4（离线凭证→恢复重放）、R3=[32,110)（恢复后凭需求二签收）各一条；');
    line('  已实签 b4 的重复领取被 409 ALREADY_SIGNED 拒绝；冻结的 b7 残件与 5 单位碎屑不可领。');
  } else if (report.path === 'witness') {
    renderAnswer('采购应答 · 需求一（见证路线：b4 领取前）', report.answers.witness);
  } else {
    renderAnswer('采购应答 · 需求二（两段边界破检后，R3 签收前）', report.answers.trace ?? report.answers.finalD2);
  }

  line('');
  hr('=');
  line(report.ok ? '结论：全部规则自检通过，剧本闭环成立。' : '结论：存在未通过的自检，请查看上方 ✘ 项。');
  line(`完整 JSON 报告：.run/demo-report-${report.path}.json`);
  hr('=');
  return report.ok;
}

async function cmdDemo(args) {
  const fixture = args.fixture ? await loadFixture(args.fixture) : await loadFixture();
  const report = await runScenario({
    path: args.path ?? 'full',
    fixture,
    keepAlive: Boolean(args.keep),
    onLog: (e) => {
      if (args.json) return;
      if (e.kind === 'check') process.stdout.write(`  ${e.ok ? '✔' : '✘'} ${e.name}\n`);
    },
  });
  if (args.json) {
    process.stdout.write(`${JSON.stringify(report, null, 2)}\n`);
  } else {
    // 自检行已实时打印；这里输出完整报告。
    renderReport(report);
  }
  if (args.keep) {
    line('');
    line(`★ 剧本已跑完；中心与合成台架保持运行，采购看板：${report.centerUrl}`);
    line('  可在看板继续办理领取/查看曲线；Ctrl+C 停止并释放端口。');
    return; // 打开的监听句柄使进程常驻
  }
  process.exitCode = report.ok ? 0 : 1;
}

async function cmdServe(args) {
  const fixture = args.fixture ? await loadFixture(args.fixture) : await loadFixture();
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
      onError: (err, obs) => console.error(`[link ${id}] 入库失败 ${obs?.kind ?? ''}: ${err.message}`),
    });
    await link.connect();
    links.set(id, link);
  }
  station.links = links;
  const center = await createCenter(ledger, { station, procurement, bench: { controller }, port: Number(args.port ?? 0) });
  process.stdout.write(JSON.stringify({
    center: center.url,
    controller: bench.addresses.controller,
    devices: bench.addresses.devices,
    endpoints: ['GET /api/state', 'POST /api/station/parts', 'POST /api/station/cuts', 'POST /api/station/mount', 'POST /api/station/experiments', 'POST /api/station/press', 'POST /api/procurement/demands', 'GET /api/procurement/answer?demandId=', 'POST /api/procurement/receive', 'POST /api/bench/advance', 'POST /api/bench/inject'],
  }, null, 2) + '\n');
  line('本地中心与合成台架已启动；打开采购看板：' + center.url + ' （Ctrl+C 停止）');
  const stop = async () => {
    for (const link of links.values()) await link.close().catch(() => {});
    controller.close();
    await center.stop().catch(() => {});
    await bench.close().catch(() => {});
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}

const args = parseArgs(process.argv.slice(2));
const command = args._[0] ?? 'demo';
if (command === 'demo') {
  cmdDemo(args).catch((err) => { console.error('demo 失败：', err); process.exit(1); });
} else if (command === 'serve') {
  cmdServe(args).catch((err) => { console.error('serve 失败：', err); process.exit(1); });
} else if (command === 'connect') {
  cmdConnect(args).catch((err) => { console.error('connect 失败：', err); process.exit(1); });
} else {
  console.error('用法：node src/cli.mjs demo [--path full|witness|aliquots] [--json] | serve [--port N] | connect --addresses <fixture首行JSON文件>');
  process.exit(1);
}

/**
 * 连接外部已启动的 `npm run fixture` 台架：把其首行公布的地址 JSON 存到文件，
 * 用 `node src/cli.mjs connect --addresses /tmp/bench.json` 接入。
 * 中心 HTTP 与看板照常启动；可用 /api/bench/advance 推进夹具事件。
 */
async function cmdConnect(args) {
  let addresses;
  if (args.addresses) {
    addresses = JSON.parse(await readFile(args.addresses, 'utf8'));
  } else if (args['addresses-json']) {
    addresses = JSON.parse(args['addresses-json']);
  } else {
    console.error('connect 需要 --addresses <地址 JSON 文件>（npm run fixture 首行输出）');
    process.exit(1);
  }
  const fixture = await loadFixture(args.fixture).catch(() => null);
  const parameters = fixture?.parameters ?? { shortMin: 70, longMin: 100, sampleMin: 10, strengthMin: 8 };
  const ledger = new Ledger({ ...parameters, ...(parameters.press ?? {}) });
  const station = new Station(ledger);
  const procurement = new Procurement(ledger);
  const controller = await new ControllerLink({ port: addresses.controller }).connect();
  const links = new Map();
  for (const [id, addr] of Object.entries(addresses.devices ?? {})) {
    const link = new DeviceLink({
      id, mode: addr.mode, port: addr.port,
      onObservation: (obs) => ledger.ingestObservation(obs),
      onGap: (info) => ledger.recordGap(id, info.boot, info),
      onError: (err, obs) => console.error(`[link ${id}] 入库失败 ${obs?.kind ?? ''}: ${err.message}`),
    });
    await link.connect();
    links.set(id, link);
  }
  station.links = links;
  const center = await createCenter(ledger, { station, procurement, bench: { controller }, port: Number(args.port ?? 0) });
  process.stdout.write(JSON.stringify({
    center: center.url,
    attachedDevices: Object.fromEntries([...links].map(([id, l]) => [id, { mode: l.mode, port: l.port, boot: l.boot }])),
  }, null, 2) + '\n');
  line('已连接外部合成台架；采购看板：' + center.url + '（Ctrl+C 停止）。');
  line('推进剧本：curl -X POST ' + center.url + '/api/bench/advance -H "content-type: application/json" -d \'{"to":20}\'');
  const stop = async () => {
    for (const link of links.values()) await link.close().catch(() => {});
    controller.close();
    await center.stop().catch(() => {});
    process.exit(0);
  };
  process.once('SIGINT', stop);
  process.once('SIGTERM', stop);
}
