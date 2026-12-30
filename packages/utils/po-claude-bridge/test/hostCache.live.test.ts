import { appendFileSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { request } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import { expect, it, vi } from 'vitest';

import { openClaudeBridgeHost } from '../../../cli/po-cli/tests/server/claudeBridgeHost.js';
import { createPoClaudeProvider } from '../index.js';
import { nodeHost } from './node-host.js';

type Sample = { input: number; cacheRead: number; cacheWrite: number };

function summarize(rows: Sample[]) {
  let reads = 0;
  let writes = 0;
  let input = 0;
  for (const row of rows) {
    reads += row.cacheRead;
    writes += row.cacheWrite;
    input += row.input;
  }
  const hits = rows.filter((row) => row.cacheRead > 0).length;
  return { requests: rows.length, hits, reads, writes, input, reuse: reads / (reads + writes + input) };
}

it('does not mistake all requests hitting for high token reuse', () => {
  expect(
    summarize([
      { cacheRead: 1, cacheWrite: 0, input: 1 },
      { cacheRead: 9, cacheWrite: 900, input: 89 },
    ]),
  ).toEqual({ requests: 2, hits: 2, reads: 10, writes: 900, input: 90, reuse: 0.01 });
});

type Host = Awaited<ReturnType<typeof openClaudeBridgeHost>>;
async function prepare(host: Host, i: number) {
  const batch = Math.floor(i / 20) + 1;
  switch (i % 20) {
    case 1:
      await host.updateTask(batch, 'pending');
      return 'create';
    case 3:
      await host.updateTask(batch, 'in_progress');
      return 'start';
    case 5:
      await host.setPlan(true);
      return 'plan-on';
    case 8:
      host.state.notice = 'Synthetic progress ' + batch;
      return 'notice';
    case 11:
      await host.setPlan(false);
      return 'plan-off';
    case 15:
      await host.updateTask(batch, 'completed');
      return 'complete';
    case 18:
      if (batch === 5) {
        host.removeNotice();
        return 'clear';
      }
  }
  return 'steady';
}
it('cycles Task and Plan without model calls', async () => {
  const root = mkdtempSync(join(tmpdir(), 'po-cycle-'));
  let host: Host | undefined;
  try {
    host = await openClaudeBridgeHost(
      root,
      () => {
        throw new Error('Unexpected model call');
      },
      true,
    );
    for (let i = 0; i < 100; i++) await prepare(host, i);
  } finally {
    await host?.dispose();
    vi.restoreAllMocks();
    rmSync(root, { recursive: true, force: true });
  }
}, 30000);
// Enforce the cap at the messages endpoint, not just at Po dispatch. Each SDK
// query has one single-use route. A retry or extra turn cannot consume another slot.
const limit = 20;
async function openBudget(ledger: string) {
  writeFileSync(ledger, '', { flag: 'wx' });
  let route = '';
  let attempts = 0;
  const record = (data: object) => appendFileSync(ledger, JSON.stringify(data) + '\n', { flush: true });
  const server = createServer(async (req, res) => {
    const deny = () => {
      res.writeHead(400).end();
    };
    const [path, search] = (req.url ?? '').split('?');
    if (!route || path !== route + '/v1/messages' || req.method !== 'POST' || attempts >= limit) return deny();
    route = '';
    try {
      const chunks: Buffer[] = [];
      for await (const chunk of req) chunks.push(chunk);
      const body = Buffer.concat(chunks);
      const { model } = JSON.parse(body.toString());
      if (model !== 'claude-haiku-4-5' && model !== 'claude-haiku-4-5-20251001') return deny();
      const attempt = ++attempts;
      record({ attempt, model });
      const headers = { ...req.headers, host: 'api.anthropic.com' };
      delete headers.connection;
      const upstream = request(
        { hostname: 'api.anthropic.com', method: 'POST', path: '/v1/messages' + (search ? '?' + search : ''), headers },
        (response) => {
          res.writeHead(response.statusCode ?? 502, response.headers);
          response.on('error', () => res.destroy());
          response.pipe(res);
        },
      );
      upstream.on('error', () => res.destroy());
      res.on('close', () => upstream.destroy());
      upstream.end(body);
    } catch {
      // Do not log headers, payloads or exception text from the transport.
      res.destroy(new Error('Haiku budget gate failed closed'));
    }
  });
  await new Promise<void>((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No attempt gate');
  return {
    next() {
      if (route || attempts >= limit) throw new Error('Unsettled or exhausted Haiku budget');
      route = '/' + crypto.randomUUID();
      return `http://127.0.0.1:${address.port}${route}`;
    },
    record,
    attempts: () => attempts,
    close() {
      server.close();
      server.closeAllConnections();
    },
  };
}

it('blocks extra turns and refuses to overwrite a previous attempt ledger', async () => {
  const root = mkdtempSync(join(tmpdir(), 'po-gate-'));
  const ledger = join(root, 'attempts');
  const gate = await openBudget(ledger);
  try {
    const endpoint = gate.next() + '/v1/messages';
    const invalid = { method: 'POST', body: JSON.stringify({ model: 'not-haiku' }) };
    expect((await fetch(endpoint, invalid)).status).toBe(400);
    expect((await fetch(endpoint, invalid)).status).toBe(400);
    expect(gate.attempts()).toBe(0);
    await expect(openBudget(ledger)).rejects.toThrow(/EEXIST/);
  } finally {
    gate.close();
    rmSync(root, { recursive: true, force: true });
  }
});

it.skipIf(process.env.PO_LIVE_HAIKU_CACHE !== '1')(
  'reuses the composed Haiku prefix',
  async () => {
    const ledger = process.env.PO_HAIKU_LEDGER;
    if (!ledger || process.env.ANTHROPIC_BASE_URL)
      throw new Error('Expected a fresh ledger and default provider endpoint');
    const root = mkdtempSync(join(tmpdir(), 'po-haiku-'));
    const { provider, runtime } = createPoClaudeProvider({ cwd: root, host: nodeHost });
    const bridge = provider.streamSimple;
    const gate = await openBudget(ledger);
    const query = runtime.queryFn;
    runtime.queryFn = ({ prompt, options }) =>
      query({
        prompt,
        options: { ...options, maxTurns: 1, env: { ...options?.env, ANTHROPIC_BASE_URL: gate.next() } },
      });
    const rows: Sample[] = [];
    const compatible: Sample[] = [];
    let calls = 0;
    let host: Awaited<ReturnType<typeof openClaudeBridgeHost>> | undefined;
    try {
      let event = 'steady';
      host = await openClaudeBridgeHost(
        root,
        (model, context, options) => {
          if (model.id !== 'claude-haiku-4-5' || ++calls > limit) throw new Error('Outside Haiku canary budget');
          console.info('Scenario', calls, event, context.messages.length, context.tools?.length);
          const stream = bridge(model, context, options);
          void stream.result().then(({ usage: { input, cacheRead, cacheWrite } }) => {
            rows.push({ input, cacheRead, cacheWrite });
            console.info('Haiku usage', rows.length, input, cacheRead, cacheWrite);
          });
          return stream;
        },
        true,
      );
      const sample = crypto.randomUUID() + ' apple pear tomato plum'.repeat(2200);
      for (let i = 0; i < limit; i++) {
        event = await prepare(host, i);
        await host.runtime.prompt((i === 0 ? sample : 'Round ' + i) + '. No tools. Reply only OK.');
        gate.record({ turn: i + 1, event, ...rows[i] });
        if (i > 0 && event !== 'plan-on' && event !== 'plan-off') compatible.push(rows[i]);
        expect(gate.attempts()).toBe(i + 1);
        expect(rows).toHaveLength(i + 1);
        expect(rows[i].input + rows[i].cacheRead + rows[i].cacheWrite).toBeGreaterThan(0);
      }
      const warm = summarize(rows.slice(1));
      // Diagnostic only. Both gates below include every warm request, even permission changes.
      console.info(JSON.stringify({ inclusive: summarize(rows), warm, compatible: summarize(compatible) }));
      expect(warm.hits).toBe(limit - 1);
      expect(warm.reuse).toBeGreaterThanOrEqual(0.98);
    } finally {
      gate.close();
      bridge.resetSession();
      await host?.dispose();
      vi.restoreAllMocks();
      rmSync(root, { recursive: true, force: true });
    }
  },
  900_000,
);
