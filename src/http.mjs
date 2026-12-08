// 本地中心 HTTP 服务：工位与采购端的统一 JSON 接口，并托管采购看板。
// 无第三方依赖，仅用 node:http。

import { createServer } from 'node:http';
import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { ROOT, DomainError } from './model.mjs';
import { Procurement } from './procurement.mjs';
import { Station } from './station.mjs';

const MAX_BODY = 1024 * 1024;

function statusFor(error) {
  if (!(error instanceof DomainError)) return 500;
  if (error.code.startsWith('UNKNOWN_')) return 404;
  if (['ALREADY_SIGNED', 'ALREADY_LOADED', 'CUT_CONFLICTS_DELIVERED'].includes(error.code)) return 409;
  if (['NOT_ELIGIBLE', 'OUT_OF_ALLOWED_SCOPE', 'TWO_BATCHES_REQUIRED', 'COUPON_CRUSHED', 'NOT_MOUNTED', 'CUT_NOT_ACTUAL'].includes(error.code)) return 422;
  return 400;
}

export async function createCenter(ledger, options = {}) {
  const station = options.station ?? new Station(ledger);
  const procurement = options.procurement ?? new Procurement(ledger);
  const bench = options.bench ?? null; // { controller }
  let dashboardHtml = null;
  try {
    dashboardHtml = await readFile(join(ROOT, 'public', 'index.html'), 'utf8');
  } catch {
    dashboardHtml = null;
  }

  const server = createServer(async (req, res) => {
    try {
      const url = new URL(req.url, 'http://127.0.0.1');
      const path = url.pathname;
      if (req.method === 'GET' && (path === '/' || path === '/index.html')) {
        if (dashboardHtml) {
          res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
          res.end(dashboardHtml);
        } else {
          sendJson(res, 200, { service: 'block-coupon-center', dashboard: 'missing' });
        }
        return;
      }
      if (path === '/api/health' && req.method === 'GET') {
        sendJson(res, 200, { ok: true, clock: ledger.clock, uptime: process.uptime() });
        return;
      }
      if (path === '/api/state' && req.method === 'GET') {
        sendJson(res, 200, ledger.snapshot());
        return;
      }

      if (path.startsWith('/api/')) {
        const body = ['POST', 'PUT', 'PATCH'].includes(req.method) ? await readBody(req) : {};
        const handled = await route({ method: req.method, path, url, body, ledger, station, procurement, bench });
        if (handled !== undefined) {
          // 服务方法可能返回 Promise（op 幂等包装）；统一等待后再序列化。
          const payload = handled.data && typeof handled.data.then === 'function' ? await handled.data : handled.data;
          sendJson(res, handled.status ?? 200, payload);
          return;
        }
      }
      sendJson(res, 404, { error: { code: 'NOT_FOUND', message: `无此接口 ${req.method} ${path}` } });
    } catch (err) {
      const status = statusFor(err);
      if (status >= 500) console.error('[center] 未处理错误：', err);
      sendJson(res, status, {
        error: {
          code: err.code ?? 'INTERNAL',
          message: err.message,
          details: err.details ?? undefined,
        },
      });
    }
  });

  const port = await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(options.port ?? 0, '127.0.0.1', () => resolve(server.address().port));
  });
  const url = `http://127.0.0.1:${port}`;

  return {
    server,
    port,
    url,
    ledger,
    station,
    procurement,
    async stop() {
      server.closeAllConnections?.();
      await new Promise((resolve) => server.close(resolve));
    },
    async start() {
      if (server.listening) return;
      await new Promise((resolve, reject) => {
        server.once('error', reject);
        server.listen(port, '127.0.0.1', resolve);
      });
    },
    close: () => server.close(),
  };
}

async function route(ctx) {
  const { method, path, url, body, ledger, station, procurement, bench } = ctx;
  const json = (data, status = 200) => ({ data, status });

  // ---- 工位：批次 / 实物 ----
  if (path === '/api/station/batches' && method === 'POST') {
    return json(station.registerBatch(body));
  }
  if (path === '/api/station/feed-change' && method === 'POST') {
    return json(station.declareFeedChange(body));
  }
  if (path === '/api/station/parts' && method === 'POST') {
    return json(station.registerPart(body));
  }
  if (path === '/api/station/inherited' && method === 'POST') {
    return json(station.loadInheritedParameters(body.parameters ?? {}, body.options ?? {}));
  }

  // ---- 切分 / 装机 / 试验 / 破检 ----
  if (path === '/api/station/cuts' && method === 'POST') {
    return json(ledger.ingestCut(body, { at: body.at ?? ledger.clock, device: body.device ?? 'api' }));
  }
  if (path === '/api/station/mount' && method === 'POST') {
    return json(station.mountCoupon(body));
  }
  if (path === '/api/station/experiments' && method === 'POST') {
    return json(station.startExperiment(body));
  }
  if (path === '/api/station/press' && method === 'POST') {
    return json(station.recordPress(body, { at: body.at ?? ledger.clock, device: body.device ?? 'api' }));
  }
  if (path === '/api/ingest/observation' && method === 'POST') {
    return json(ledger.ingestObservation(body));
  }

  // ---- 台架控制代理 ----
  if (path === '/api/bench/advance' && method === 'POST') {
    if (!bench?.controller) throw new DomainError('BENCH_UNAVAILABLE', '本中心未挂载台架控制端');
    return json(await bench.controller.advance(body.to));
  }
  if (path === '/api/bench/inject' && method === 'POST') {
    if (!bench?.controller) throw new DomainError('BENCH_UNAVAILABLE', '本中心未挂载台架控制端');
    return json(await bench.controller.inject(body.device, body.kind, body.body));
  }
  if (path === '/api/bench/control' && method === 'POST') {
    if (!bench?.controller) throw new DomainError('BENCH_UNAVAILABLE', '本中心未挂载台架控制端');
    return json(await bench.controller.control(body.device, body.op));
  }
  if (path === '/api/bench/commands' && method === 'GET') {
    if (!bench?.controller) throw new DomainError('BENCH_UNAVAILABLE', '本中心未挂载台架控制端');
    return json({ commands: await bench.controller.commands() });
  }

  // ---- 采购：需求与覆盖应答 ----
  if (path === '/api/procurement/demands' && method === 'POST') {
    return json(procurement.createDemand(body));
  }
  if (path === '/api/procurement/demands' && method === 'GET') {
    return json({ demands: procurement.listDemands() });
  }
  if (path === '/api/procurement/answer' && method === 'GET') {
    const demandId = url.searchParams.get('demandId');
    return json(procurement.answer(demandId));
  }
  if (path === '/api/procurement/answer' && method === 'POST') {
    return json(procurement.answer(body.demandId));
  }
  if (path === '/api/procurement/pickups' && method === 'POST') {
    return json(procurement.confirmLoad(body), 201);
  }
  if (path === '/api/procurement/sign' && method === 'POST') {
    return json(procurement.signPickup(body));
  }
  if (path === '/api/procurement/receive' && method === 'POST') {
    return json(await procurement.receive(body), 201);
  }
  if (path === '/api/procurement/pickups' && method === 'GET') {
    return json({ pickups: procurement.listPickups(), signoffs: procurement.listSignoffs() });
  }
  return undefined;
}

function readBody(req) {
  return new Promise((resolve, reject) => {
    let size = 0;
    const chunks = [];
    req.on('data', (chunk) => {
      size += chunk.length;
      if (size > MAX_BODY) {
        reject(new DomainError('BODY_TOO_LARGE', '请求体超过 1MiB'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      if (!chunks.length) return resolve({});
      try {
        resolve(JSON.parse(Buffer.concat(chunks).toString('utf8')));
      } catch (err) {
        reject(new DomainError('BAD_JSON', `请求体不是合法 JSON：${err.message}`));
      }
    });
    req.on('error', reject);
  });
}

function sendJson(res, status, data) {
  const payload = JSON.stringify(data, null, 2);
  res.writeHead(status, {
    'content-type': 'application/json; charset=utf-8',
    'content-length': Buffer.byteLength(payload),
  });
  res.end(payload);
}
