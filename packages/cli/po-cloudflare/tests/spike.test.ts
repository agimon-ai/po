// Phase 0 gate: runs src/bin/spike.ts in workerd through wrangler's createTestHarness, which
// builds with the same pipeline as `wrangler dev`. Each route reports what it observed; the
// gates below decide whether the M1 design holds. vitest-pool-workers needs vitest ^4.1 and
// the repo is on 5, so tests drive the Worker from Node instead.
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { resolve } from 'node:path';

import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

let stub: Server;
let server: TestHarness;

async function get(path: string): Promise<Record<string, unknown>> {
  const response = await server.fetch(path);
  const body = (await response.json()) as Record<string, unknown>;
  console.log(path, JSON.stringify(body, null, 2));
  expect(response.status, JSON.stringify(body)).toBe(200);
  return body;
}

beforeAll(async () => {
  // Minimal OpenAI-compatible SSE endpoint, split across two writes to prove streaming.
  stub = createServer((_req, res) => {
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    const chunk = (delta: object, finish: string | null = null) =>
      `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'stub-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    res.write(chunk({ role: 'assistant', content: 'hel' }));
    setTimeout(() => {
      res.write(chunk({ content: 'lo' }));
      res.write(chunk({}, 'stop'));
      res.end('data: [DONE]\n\n');
    }, 20);
  });
  await new Promise<void>((r) => stub.listen(0, '127.0.0.1', r));
  const origin = `http://127.0.0.1:${(stub.address() as AddressInfo).port}`;
  server = createTestHarness({
    root: resolve(import.meta.dirname, '..'),
    workers: [{ configPath: 'wrangler.spike.jsonc', vars: { STUB_ORIGIN: origin } }],
  });
  await server.listen();
});

afterAll(async () => {
  await server?.close();
  stub?.close();
});

describe('S1 DO SQLite', () => {
  it('passes pi-durable storage conformance over the pi-durable DurableObjectSqliteDatabase', async () => {
    const body = await get('/s1/conformance');
    expect(body.total).toBeGreaterThan(0);
    expect(body.failed).toEqual([]);
  });

  it('passes pi-durable ExecutionEnv conformance over DoFileSystem, plus the Po guards', async () => {
    const body = await get('/s1/fs-conformance');
    expect(body.total).toBeGreaterThan(30);
    expect(body.names).toContain('po: files are capped at 1 MiB');
    expect(body.failed).toEqual([]);
  });

  it("passes the same conformance with /workspace in Computer's Workspace store", async () => {
    const body = await get('/s1/routed-fs-conformance');
    expect(body.total).toBeGreaterThan(25);
    expect(body.names).toContain('routed: /workspace holds files past the table cap, up to its own');
    expect(body.failed).toEqual([]);
  });

  it('rolls back a rejected async transaction and queues outside work behind it', async () => {
    const body = await get('/s1/rollback');
    expect(body.rejected).toBe('boom');
    expect(body.rowsAfterRollback).toBe(0);
    expect(body.order).toEqual(['tx', 'outside']);
    expect(body.committed).toEqual([10, 11]);
  });

  it('reports value types, blob limits and forbidden statements', async () => {
    const body = await get('/s1/types');
    expect(body.blobRoundTrip).toBe(true);
    expect(body.text).toBe('hé');
  });

  it('persists across a Durable Object eviction', async () => {
    await get('/s1/persist-write?id=persist&v=kept');
    await server.getWorker().evictDurableObject('SpikeObject', { name: 'persist' });
    expect(await get('/s1/persist-read?id=persist')).toEqual(['kept']);
  });
});

describe('S2 libraries', () => {
  it('runs Effect service injection and a streamed pi-ai completion', async () => {
    const body = await get('/s2');
    expect(body.effectInject).toEqual({ n: 7 });
    expect(body.piAiStream).toEqual({ text: 'hello', terminal: 'done' });
  });
});

describe('S3 nodejs_compat', () => {
  it('provides the pure modules M1 keeps', async () => {
    const body = await get('/s3');
    for (const key of [
      'randomUUID',
      'createHash',
      'createHmac',
      'randomBytes',
      'timingSafeEqual',
      'isDeepStrictEqual',
      'Buffer',
    ])
      expect(body[key], key).toBe(true);
  });
});

describe('S4 WebSocket', () => {
  it('echoes through a Durable Object WebSocketPair', async () => {
    const response = await server.fetch('/s4?id=ws', { headers: { upgrade: 'websocket' } });
    const ws = response.webSocket;
    expect(ws).toBeTruthy();
    ws!.accept();
    const reply = new Promise<string>((r) =>
      ws!.addEventListener('message', (e) => r(typeof e.data === 'string' ? e.data : '')),
    );
    ws!.send('ping');
    expect(await reply).toBe('echo:ping');
    ws!.close();
  });
});
