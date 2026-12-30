import { generateKeyPairSync } from 'node:crypto';
import { once } from 'node:events';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { SignedRosterLinkProof } from '@agimon-ai/po-mesh/rosterPeerLink';
import { build } from 'tsdown';
import { afterAll, beforeAll, expect, it, onTestFinished } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';
import { endpoint } from './fixtures/meshRelayWorker';

const out = mkdtempSync(join(tmpdir(), 'mesh-relay-'));
const isolates: TestHarness[] = [];
beforeAll(async () => {
  const edge = edgeInputOptions([]);
  const modules = new Set<string>();
  await build({
    ...edge,
    plugins: [
      ...edge.plugins,
      {
        name: 'record-peer-entry',
        transform(_code: string, id: string) {
          modules.add(id);
        },
      },
    ],
    entry: { worker: join(import.meta.dirname, 'fixtures/meshRelayWorker.ts') },
    config: false,
    outDir: out,
    dts: false,
    format: 'esm',
    platform: 'neutral',
    logLevel: 'silent',
  });
  expect([...modules].some((id) => id.endsWith('/peerLink/roster.edge.ts'))).toBe(true);
  expect([...modules].filter((id) => id.includes('/nodeSealedChannel'))).toEqual([]);
  // Independent harnesses prevent a workerd-to-workerd case sharing module state.
  for (const name of ['mesh-left', 'mesh-right']) {
    const configPath = name + '.json';
    writeFileSync(
      join(out, configPath),
      JSON.stringify({
        name,
        main: 'worker.js',
        compatibility_date: '2026-10-01',
        compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
      }),
    );
    const server = createTestHarness({ root: out, workers: [{ configPath }] });
    isolates.push(server);
    await server.listen();
  }
});
afterAll(async () => {
  await Promise.all(isolates.map((s) => s.close()));
  rmSync(out, { recursive: true, force: true });
});
function peer(runtime: string, index: number) {
  const local = endpoint();
  return async (path: string, input: unknown = {}, status = 200) => {
    const init = { method: 'POST', body: JSON.stringify(input) };
    const response =
      runtime === 'node'
        ? await local(new Request('http://localhost' + path, init))
        : await isolates[index].fetch(path, init);
    expect(response.status, path).toBe(status);
    return await response.json();
  };
}
async function seal(sender: ReturnType<typeof peer>, message: string) {
  const result = (await sender('/seal', { message })) as { ok: boolean; envelope: { n: string; c: string; v: number } };
  expect(result.ok).toBe(true);
  expect(JSON.stringify(result.envelope)).not.toContain(message);
  return result.envelope;
}
it.each([
  ['node', 'node'],
  ['node', 'workerd'],
  ['workerd', 'node'],
  ['workerd', 'workerd'],
])('%s initiates a roster link to %s', async (source, target) => {
  const left = peer(source, 0),
    right = peer(target, 1);
  const hosts = ['left', 'right'].map((hostId) => {
    const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    return {
      hostId,
      key: pair.privateKey.export({ format: 'pem', type: 'pkcs8' }),
      publicKey: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
    };
  });
  const roster = { networkId: 'org', epoch: 1, hosts: hosts.map(({ hostId, publicKey }) => ({ hostId, publicKey })) };
  const reset = () => Promise.all([left('/init', { ...hosts[0], roster }), right('/init', { ...hosts[1], roster })]);
  await reset();
  let offer!: { proof: SignedRosterLinkProof; token: string };
  const bridge = createServer(async (req, res) => {
    try {
      let body = '';
      for await (const chunk of req) body += chunk.toString();
      offer = JSON.parse(body);
      const reply = await right('/accept', offer);
      res.end(JSON.stringify(reply));
    } catch {
      res.writeHead(500).end();
    }
  });
  bridge.listen(0, '127.0.0.1');
  await once(bridge, 'listening');
  onTestFinished(() => new Promise<void>((done) => bridge.close(() => done())));
  const connect = () =>
    left('/connect', { hostId: 'right', bridge: 'http://127.0.0.1:' + (bridge.address() as AddressInfo).port });
  const generation = await connect();
  const firstKey = offer.proof.payload.publicKey;
  await right('/accept', offer, 403);
  for (const [sender, receiver] of [
    [left, right],
    [right, left],
  ]) {
    const message = 'allowed:' + crypto.randomUUID();
    const frame = await seal(sender, message);
    expect(await sender('/open', { frame })).toBeNull();
    const c = (frame.c.startsWith('A') ? 'B' : 'A') + frame.c.slice(1);
    expect(await receiver('/open', { frame: { ...frame, c } })).toBeNull();
    expect(await receiver('/open', { frame })).toBe(message);
    expect(await receiver('/open', { frame })).toBeNull();
    expect(await receiver('/open', { frame: await seal(sender, 'unauthorized') })).toBeNull();
  }
  const old = await seal(left, 'allowed:stale');
  await right('/rotate');
  expect(await right('/open', { frame: old })).toBeNull();
  expect(await right('/seal', { message: 'allowed:test' })).toMatchObject({ ok: false });
  await reset();
  await right('/expire');
  await right('/accept', offer, 403);
  await reset();
  await right('/accept', { ...offer, token: 'wrong' }, 403);
  const forged = { ...offer.proof, payload: { ...offer.proof.payload, challenge: crypto.randomUUID() } };
  await right('/accept', { ...offer, proof: forged }, 403);
  expect(await connect()).not.toBe(generation);
  expect(offer.proof.payload.publicKey).not.toBe(firstKey);
  expect(await right('/open', { frame: old })).toBeNull();
  expect(await right('/open', { frame: await seal(left, 'allowed:fresh') })).toBe('allowed:fresh');
});
