import { createHash } from 'node:crypto';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { build } from 'tsdown';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';
import { COMPOSED_PACKAGES, WEB_ONLY_PACKAGES } from '../src/composition/composedPackages';

const out = mkdtempSync(join(tmpdir(), 'space-account-'));
const issuer = 'https://cloud.test';
const sha = (data: string | Uint8Array) => createHash('sha256').update(data).digest('hex');
const key = sha(JSON.stringify([issuer, 'ada']));
const prefix = 'v2/accounts/' + key + '/spaces/personal/';
let server: TestHarness;

beforeAll(async () => {
  await build({
    cwd: resolve(import.meta.dirname, '..'),
    config: false,
    entry: { worker: 'tests/spaceAccount/worker.ts' },
    outDir: out,
    format: 'esm',
    platform: 'neutral',
    dts: false,
    ...edgeInputOptions([...COMPOSED_PACKAGES, ...WEB_ONLY_PACKAGES]),
    logLevel: 'silent',
  });
  writeFileSync(
    join(out, 'wrangler.jsonc'),
    JSON.stringify({
      name: 'space-account',
      main: 'worker.js',
      compatibility_date: '2026-10-01',
      compatibility_flags: ['nodejs_compat', 'no_nodejs_global_timers'],
      durable_objects: { bindings: [{ name: 'PO_OWNER', class_name: 'HostedOwner' }] },
      migrations: [{ tag: 'v1', new_sqlite_classes: ['HostedOwner'] }],
      r2_buckets: [{ binding: 'PO_ARTIFACTS', bucket_name: 'local-space' }],
      vars: {
        PO_CLOUD_MODE: 'signed-in',
        PO_IDENTITY_ISSUER: issuer,
        PO_VAULT_KEY: 'Y2xvdWQtdGVzdC1wby12YXVsdC1rZXktMDEyMzQ1Njc=',
      },
    }),
  );
  server = createTestHarness({ root: out, workers: [{ configPath: 'wrangler.jsonc' }] });
  await server.listen();
});
afterAll(async () => {
  await server?.close();
  rmSync(out, { recursive: true, force: true });
});

const content = (path: string, space = 'personal') => '/api/plugins/space/content?space=' + space + '&path=' + path;
const bytes = new Uint8Array([255, 0, 128, 3]);
it.each(['fixed', 'chunked'])('streams %s conditional Space uploads through account RPC', async (path) => {
  const put = (headers: Record<string, string>, body = bytes) =>
    server.fetch(content(path), { method: 'PUT', headers, body });
  const create = { 'x-create-only': 'true' };
  const first = await put(create);
  expect(first.status, await first.text()).toBe(200);
  expect((await put(create)).status).toBe(409);
  expect((await put({ 'x-expected-sha256': '0'.repeat(64) })).status).toBe(409);
  const read = await server.fetch(content(path));
  expect(new Uint8Array(await read.arrayBuffer())).toEqual(bytes);
  expect((await put({ 'x-expected-sha256': sha(bytes) }, bytes.slice(1))).status).toBe(200);
  const range = await server.fetch(content(path), { headers: { range: 'bytes=0-1' } });
  expect(range.status).toBe(206);
  expect(new Uint8Array(await range.arrayBuffer())).toEqual(bytes.slice(1, 3));
  expect(await (await server.fetch('/keys')).json()).toContain(prefix + path);
});

it('isolates account namespaces and rejects mismatched orgs and nonmembers of Shared', async () => {
  expect((await server.fetch(content('private'), { method: 'PUT', body: bytes })).status).toBe(200);
  expect((await server.fetch(content('private'), { headers: { subject: 'bea' } })).status).toBe(404);
  const spaces = async (subject: string) => {
    const response = await server.fetch('/api/plugins/space/spaces', { headers: { subject } });
    const { spaces } = (await response.json()) as { spaces: { id: string }[] };
    return spaces.map((space) => space.id);
  };
  expect(await spaces('ada')).toEqual(['personal', 'shared']);
  expect(await spaces('bea')).toEqual(['personal']);
  expect((await server.fetch(content('private'), { headers: { org: 'other' } })).status).toBe(403);
  expect((await server.fetch(content('private', 'shared'), { headers: { subject: 'bea' } })).status).toBe(404);
});

it('refuses unfenced outgoing pins without mutating the source', async () => {
  expect((await server.fetch(content('source'), { method: 'PUT', body: bytes })).status).toBe(200);
  await expect(server.fetch('/transfer?key=' + key)).rejects.toThrow('exclusive writer authority');
  expect(new Uint8Array(await (await server.fetch(content('source'))).arrayBuffer())).toEqual(bytes);
});

it('delegates incoming exclusive publication and recovery probes to the account owner', async () => {
  const publish = (body: Uint8Array<ArrayBuffer>) => server.fetch('/transfer?key=' + key, { method: 'PUT', body });
  const result = (await (await publish(bytes)).json()) as { opId: string; published: string };
  expect(result.opId).toBeTruthy();
  expect(result.published).toBe(result.opId);
  expect((await publish(bytes.slice(1))).status).toBe(409);
  const keys = (await (await server.fetch('/keys')).json()) as string[];
  expect(keys).toContain(prefix + 'received');
  expect(keys.every((key) => key.startsWith(prefix))).toBe(true);
  expect(new Uint8Array(await (await server.fetch(content('received'))).arrayBuffer())).toEqual(bytes);
});
