// Phase 7 self-host web v1: owner sign-in with the attach token, the cookie gate over the shell and the
// web UI's REST and sockets, all in bearer mode on workerd. Refusals first, then the happy path.
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import {
  createProtocolClient,
  PoSessionContract,
  webSocketLink,
  type WebSocketLike,
} from '@agimon-ai/po-core/sessionProtocol';
import type { SignedBundleManifest } from '@agimon-ai/po-web-security';
import { verifyBundleAsset, verifySignedBundleManifest } from '@agimon-ai/po-web-security/browser';
import { build } from 'tsdown';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { copyShell, copyWorkerResources, SELF_HOST_META } from '../scripts/copyShell.mjs';
import { revisionFrom, signingKeyFrom } from '../scripts/signShell.mjs';
import workerBuild from '../tsdown.config';
import { ownerRestartPlugin, restartOwner } from './fixtures/restartOwner';

const ROOT = resolve(import.meta.dirname, '..');
const TEST_ROOT = mkdtempSync(join(tmpdir(), 'po-self-host-'));
const TOKEN = 'self-host-attach-token-0123456789abcdef';
const ORIGIN = 'https://po.test';
// The harness hands the Worker http:// URLs and Origins even for https:// requests, so the pin is http here.
const PINNED = 'http://po.pinned.test';
const REPLY = 'self-host stub reply';
const STUB_KEY = 'self-host-stub-key-never-listed';
const CSRF = { 'x-po-csrf': '1' };
// OWNER_LOGIN_ATTEMPTS in poOwnerObject.ts, which imports cloudflare:workers and so cannot load here.
const OWNER_LOGIN_ATTEMPTS = 10;

let stub: Server;
let server: TestHarness;
let pinned: TestHarness;
let shortToken: TestHarness;
let signedServer: TestHarness;
let signed: SignedBundleManifest;
const REVISION = 7;
// A throwaway test key, generated per run. Never a real release key.
const TEST_KEY = generateKeyPairSync('ec', {
  namedCurve: 'prime256v1',
  privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
  publicKeyEncoding: { type: 'spki', format: 'pem' },
}).privateKey;

function harness(vars: Record<string, string>, configPath = 'wrangler.jsonc'): TestHarness {
  return createTestHarness({ root: TEST_ROOT, workers: [{ configPath, vars }] });
}

/** A po-web dist layout (web + pwa) and a built plugin composition, laid out and signed by the real build script. */
function signedAssets(): string {
  const web = join(TEST_ROOT, 'po-web-dist');
  mkdirSync(join(web, 'web/assets'), { recursive: true });
  mkdirSync(join(web, 'pwa'), { recursive: true });
  writeFileSync(join(web, 'web/index.html'), '<!doctype html><html><head><title>Po</title></head><body></body></html>');
  writeFileSync(join(web, 'web/assets/app.js'), 'export const signedShell = true;');
  writeFileSync(join(web, 'web/assets/app.js.map'), '{}');
  writeFileSync(join(web, 'pwa/pwa.js'), 'export {};');
  writeFileSync(join(web, 'pwa/sw.js'), 'self.skipWaiting();');
  writeFileSync(join(web, 'pwa/manifest.webmanifest'), '{"name":"Po"}');
  const plugins = join(TEST_ROOT, 'plugins');
  mkdirSync(join(plugins, 'slots'), { recursive: true });
  writeFileSync(join(plugins, 'slots/mcp.js'), 'export const webPlugin = { id: "mcp" };');
  writeFileSync(join(plugins, 'slots/mcp.js.map'), '{}');
  const out = join(TEST_ROOT, 'signed-assets');
  signed = copyShell({ web, out, signingKey: TEST_KEY, revision: REVISION, plugins })!;
  copyWorkerResources(TEST_ROOT, out);
  return out;
}

beforeAll(async () => {
  await build({
    ...workerBuild,
    plugins: [workerBuild.plugins, ownerRestartPlugin],
    cwd: ROOT,
    config: false,
    outDir: TEST_ROOT,
    logLevel: 'silent',
  });
  const assets = join(TEST_ROOT, 'assets');
  mkdirSync(join(assets, 'assets'), { recursive: true });
  mkdirSync(join(assets, 'pwa'), { recursive: true });
  writeFileSync(
    join(assets, 'index.html'),
    '<!doctype html><html><head><title>Po cockpit</title></head><body></body></html>',
  );
  writeFileSync(join(assets, 'assets/app.js'), 'export const shell = true;');
  writeFileSync(join(assets, 'pwa/manifest.webmanifest'), '{"name":"Po"}');
  writeFileSync(join(assets, 'pwa/sw.js'), 'self.skipWaiting();');
  copyWorkerResources(TEST_ROOT, assets);
  const config = readFileSync(resolve(ROOT, 'wrangler.jsonc'), 'utf8')
    .replace('"main": "dist/worker.js"', `"main": ${JSON.stringify(join(TEST_ROOT, 'worker.js'))}`)
    .replace('"directory": "dist/assets"', `"directory": ${JSON.stringify(assets)}`)
    // Even an unused Workers AI binding opens a billed remote preview at harness startup.
    .replace('"ai": { "binding": "AI" },', '"vars": { "AI": {} },');
  writeFileSync(
    join(TEST_ROOT, 'wrangler.jsonc'),
    config
      // Session deletion must verify its prefixes against a real local binding.
      .replace('// "r2_buckets"', '"r2_buckets"'),
  );
  writeFileSync(
    join(TEST_ROOT, 'wrangler.signed.jsonc'),
    config.replace(`"directory": ${JSON.stringify(assets)}`, `"directory": ${JSON.stringify(signedAssets())}`),
  );
  stub = createServer((request, response) => {
    request.resume();
    request.on('end', () => {
      const chunk = (delta: object, finish: string | null = null) =>
        `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'stub-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
      response.writeHead(200, { 'content-type': 'text/event-stream' });
      response.write(chunk({ role: 'assistant', content: REPLY }));
      response.write(chunk({}, 'stop'));
      response.end('data: [DONE]\n\n');
    });
  });
  await new Promise<void>((done) => stub.listen(0, '127.0.0.1', done));
  // A key from before provider settings: the owner moves it into sealed storage once.
  const model = {
    PO_DEFAULT_PROVIDER: 'stub',
    PO_DEFAULT_MODEL: 'stub-model',
    PO_PROVIDER_BASE_URL: `http://127.0.0.1:${(stub.address() as AddressInfo).port}/v1`,
    PO_PROVIDER_API_KEY: STUB_KEY,
    PO_ORG_KEY_WRAP: 'self-host-test-provider-wrap-secret-0123456789',
    PO_VAULT_KEY: 'c2VsZmhvc3QtdGVzdC1wby12YXVsdC1rZXktMDEyMzQ=',
  };
  server = harness({ PO_ATTACH_TOKEN: TOKEN, ...model });
  pinned = harness({ PO_ATTACH_TOKEN: TOKEN, PO_SELF_HOST_ORIGIN: PINNED });
  shortToken = harness({ PO_ATTACH_TOKEN: 'too-short' });
  signedServer = harness({ PO_ATTACH_TOKEN: TOKEN }, 'wrangler.signed.jsonc');
  await Promise.all([server.listen(), pinned.listen(), shortToken.listen(), signedServer.listen()]);
});

afterAll(async () => {
  await Promise.all([server?.close(), pinned?.close(), shortToken?.close(), signedServer?.close()]);
  stub?.close();
  rmSync(TEST_ROOT, { recursive: true, force: true });
});

function signIn(
  target: TestHarness,
  token: string,
  headers: Record<string, string> = { origin: ORIGIN, ...CSRF },
  base = ORIGIN,
) {
  return target.fetch(`${base}/api/owner/session`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', ...headers },
    body: JSON.stringify({ token }),
  });
}

async function ownerCookie(target: TestHarness = server): Promise<string> {
  const response = await signIn(target, TOKEN);
  expect(response.status, await response.clone().text()).toBe(204);
  return response.headers.get('set-cookie')!.split(';')[0]!;
}

const get = (path: string, headers: Record<string, string> = {}) => server.fetch(`${ORIGIN}${path}`, { headers });
const send = (method: string, path: string, headers: Record<string, string>, body?: unknown) =>
  server.fetch(`${ORIGIN}${path}`, {
    method,
    headers: { 'content-type': 'application/json', ...headers },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }),
  });
const upgrade = (path: string, headers: Record<string, string>) =>
  server.fetch(`${ORIGIN}${path}`, { headers: { upgrade: 'websocket', ...headers } });

describe('refusals', () => {
  it('without a cookie: API and assets answer 401, a page navigation goes to the sign-in page', async () => {
    for (const path of ['/api/workspaces', '/assets/app.js', '/hosts/cloud/api/workspaces', '/api/owner/whatever'])
      expect((await get(path)).status, path).toBe(401);
    const navigation = await server.fetch(`${ORIGIN}/`, { headers: { accept: 'text/html' }, redirect: 'manual' });
    expect(navigation.status).toBe(302);
    expect(navigation.headers.get('location')).toBe('/api/owner/sign-in');
    expect((await upgrade('/api/workspaces/default/sessions/a/ws', { origin: ORIGIN })).status).toBe(401);
    expect(await (await get('/api/owner/session')).json()).toEqual({ signedIn: false });
    const page = await get('/api/owner/sign-in');
    expect(page.status).toBe(200);
    expect(page.headers.get('content-security-policy')).toContain("script-src 'nonce-");
    expect(await page.text()).toContain('/api/owner/session');
  });

  it('refuses a wrong token without a cookie', async () => {
    const response = await signIn(server, 'not-the-attach-token-but-just-as-long-000');
    expect(response.status).toBe(401);
    expect(response.headers.get('set-cookie')).toBeNull();
    expect((await signIn(server, '')).status).toBe(401);
  });

  it('refuses sign-in with an attach token shorter than 32 characters', async () => {
    expect((await signIn(shortToken, 'too-short')).status).toBe(503);
  });

  it('refuses a wrong Origin or Host', async () => {
    expect((await signIn(server, TOKEN, { origin: 'https://evil.example', ...CSRF })).status).toBe(403);
    expect((await signIn(server, TOKEN, CSRF)).status).toBe(403);
    // PO_SELF_HOST_ORIGIN pins the public host: the right token at another host is refused.
    expect((await signIn(pinned, TOKEN, { origin: ORIGIN, ...CSRF })).status).toBe(403);
    const cookie = await ownerCookie();
    expect((await get('/api/workspaces', { cookie, origin: 'https://evil.example' })).status).toBe(403);
    expect((await get('/', { cookie, origin: 'https://evil.example' })).status).toBe(403);
    expect(
      (await upgrade('/api/workspaces/default/sessions/a/ws', { cookie, origin: 'https://evil.example' })).status,
    ).toBe(403);
  });

  it('refuses a mutating request without the CSRF header', async () => {
    expect((await signIn(server, TOKEN, { origin: ORIGIN })).status).toBe(403);
    const cookie = await ownerCookie();
    expect((await send('POST', '/api/workspaces/default/sessions', { cookie, origin: ORIGIN }, {})).status).toBe(403);
    expect((await send('POST', '/api/workspaces', { cookie, origin: ORIGIN }, {})).status).toBe(403);
    expect((await send('DELETE', '/api/owner/session', { cookie, origin: ORIGIN })).status).toBe(403);
    expect(await (await get('/api/owner/session', { cookie })).json()).toEqual({ signedIn: true });
  });

  it('admits only the exact __Host- cookie on Path=/, and only on the self-host routes', async () => {
    const response = await signIn(server, TOKEN);
    const header = response.headers.get('set-cookie')!;
    expect(header).toMatch(/^__Host-po_owner=[A-Za-z0-9_-]{43};/u);
    for (const attribute of ['Path=/', 'HttpOnly', 'Secure', 'SameSite=Strict', 'Max-Age=604800'])
      expect(header.split('; ')).toContain(attribute);
    expect(header).not.toMatch(/Domain=/iu);
    const value = header.split(';')[0]!.split('=')[1]!;
    expect((await get('/api/workspaces', { cookie: `po_owner=${value}` })).status).toBe(401);
    expect((await get('/api/workspaces', { cookie: `__Secure-po_owner=${value}` })).status).toBe(401);
    const cookie = `__Host-po_owner=${value}`;
    for (const path of ['/api/networks/x/roster', '/hosts/cloud/other'])
      expect((await get(path, { cookie })).status, path).toBe(404);
    // The owner cookie is no identity session: identity routes ignore it.
    expect((await get('/api/auth/get-session', { cookie })).status).toBe(503);
  });

  it('has no global tier in bearer mode: account settings answer 404 to every caller', async () => {
    const cookie = await ownerCookie();
    const path = '/api/account/settings?org=x';
    expect((await get(path)).status).toBe(404);
    expect((await get(path, { cookie })).status).toBe(404);
    expect((await get(path, { authorization: `Bearer ${TOKEN}` })).status).toBe(404);
    expect((await send('PUT', `${path}&expectedHash=x`, { cookie, origin: ORIGIN, ...CSRF }, 'a: 1')).status).toBe(404);
    for (const route of ['/api/networks/x/hosts/visible', '/api/networks/x/hosts/h/visibility'])
      expect((await get(route, { cookie })).status, route).toBe(404);
  });

  it('locks every caller out after repeated failures, even with the right token', async () => {
    const pinnedHeaders = { origin: PINNED, ...CSRF };
    for (let attempt = 1; attempt < OWNER_LOGIN_ATTEMPTS; attempt += 1)
      expect((await signIn(pinned, `wrong-${attempt}`, pinnedHeaders, PINNED)).status).toBe(401);
    expect((await signIn(pinned, 'wrong-last', pinnedHeaders, PINNED)).status).toBe(429);
    const locked = await signIn(pinned, TOKEN, pinnedHeaders, PINNED);
    expect(locked.status).toBe(429);
    expect(locked.headers.get('retry-after')).toBe('900');
    expect(locked.headers.get('set-cookie')).toBeNull();
  });
});

describe('happy path', () => {
  it('deletes a session on a standalone Worker without an R2 binding', async () => {
    const cookie = await ownerCookie(signedServer);
    const headers = { cookie, origin: ORIGIN, ...CSRF, 'content-type': 'application/json' };
    const base = `${ORIGIN}/api/workspaces/default/sessions`;
    const created = await signedServer.fetch(base, { method: 'POST', headers, body: '{}' });
    expect(created.status).toBe(201);
    const { sessionId } = (await created.json()) as { sessionId: string };
    const path = `${base}/${sessionId}`;
    expect((await signedServer.fetch(path, { method: 'DELETE', headers })).status).toBe(204);
    expect((await signedServer.fetch(path, { headers })).status).toBe(404);
  });

  it('signs in, serves the marked shell, lists, creates, chats in and deletes a session, then signs out', async () => {
    const cookie = await ownerCookie();
    const shell = await get('/', { cookie, accept: 'text/html' });
    expect(shell.status).toBe(200);
    expect(await shell.text()).toContain('<meta name="po-self-host" content="1">');
    const deepLink = await get('/session/anything', { cookie, accept: 'text/html' });
    expect(deepLink.status).toBe(200);
    expect(await deepLink.text()).toContain('po-self-host');
    expect(await (await get('/assets/app.js', { cookie })).text()).toBe('export const shell = true;');
    expect(await (await get('/manifest.webmanifest', { cookie })).text()).toBe('{"name":"Po"}');

    const listed = (await (await get('/api/workspaces', { cookie })).json()) as { workspaces: { id: string }[] };
    expect(listed.workspaces).toEqual([{ id: 'default', name: 'Default', root: '/workspace', sessions: [] }]);
    const mutating = { cookie, origin: ORIGIN, ...CSRF };
    const created = await send('POST', '/hosts/cloud/api/workspaces/default/sessions', mutating, { name: 'Web' });
    expect(created.status, await created.clone().text()).toBe(201);
    const { sessionId } = (await created.json()) as { sessionId: string };
    const sessions = (await (await get('/hosts/cloud/api/workspaces/default/sessions', { cookie })).json()) as {
      sessions: { id: string; name: string; workspaceId: string }[];
    };
    expect(sessions.sessions).toEqual([
      // attached: po-web enables the composer only for attached sessions.
      expect.objectContaining({ id: sessionId, name: 'Web', workspaceId: 'default', attach: 'attached' }),
    ]);
    expect((await upgrade('/api/workspaces/default/sessions/not-listed/ws', { cookie, origin: ORIGIN })).status).toBe(
      404,
    );

    const opened = await upgrade(`/hosts/cloud/api/workspaces/default/sessions/${sessionId}/ws`, {
      cookie,
      origin: ORIGIN,
    });
    expect(opened.status).toBe(101);
    const socket = opened.webSocket!;
    socket.accept();
    const client = createProtocolClient({ openLink: async () => webSocketLink(socket as unknown as WebSocketLike) });
    await client.connect();
    const session = await client.get(PoSessionContract, { sessionId });
    await session.prompt({ text: 'Say hello', waitFor: 'settled' });
    const page = await session.readTranscriptPage({});
    session.release();
    client.dispose();
    expect(JSON.stringify(page.entries)).toContain(REPLY);

    // Bearer admission keeps working beside the cookie, for the same list.
    const bearer = await get('/api/workspaces/default/sessions', { authorization: `Bearer ${TOKEN}` });
    expect(((await bearer.json()) as { sessions: { id: string }[] }).sessions.map((entry) => entry.id)).toEqual([
      sessionId,
    ]);

    expect((await send('DELETE', `/api/workspaces/default/sessions/${sessionId}`, mutating)).status).toBe(204);
    expect((await get(`/api/workspaces/default/sessions/${sessionId}`, { cookie })).status).toBe(404);
    expect((await upgrade(`/api/workspaces/default/sessions/${sessionId}/ws`, { cookie, origin: ORIGIN })).status).toBe(
      404,
    );
    const storage = await server
      .getWorker()
      .getDurableObjectStorage('PoSessionObject', { name: `default/${sessionId}` });
    expect(
      await storage.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '_cf_%' AND name NOT IN ('sqlite_sequence','__miniflare_do_name')",
      ),
    ).toEqual([]);

    const signedOut = await send('DELETE', '/api/owner/session', mutating);
    expect(signedOut.status).toBe(204);
    expect(signedOut.headers.get('set-cookie')).toContain('Max-Age=0');
    expect((await get('/api/workspaces', { cookie })).status).toBe(401);
  });

  it('answers the dashboard menus: a + session, one workspace, empty history, delete and restart', async () => {
    const cookie = await ownerCookie();
    const mutating = { cookie, origin: ORIGIN, ...CSRF };
    const general = await send('POST', '/hosts/cloud/api/sessions', mutating, { name: 'Notes' });
    expect(general.status, await general.clone().text()).toBe(201);
    const plain = (await general.json()) as { sessionId: string; workspace: { id: string }; session: { name: string } };
    expect(plain.workspace.id).toBe('default');
    expect(plain.session.name).toBe('Notes');

    const { workspace } = (await (
      await send('POST', '/hosts/cloud/api/workspaces', mutating, { name: 'Lab' })
    ).json()) as {
      workspace: { id: string };
    };
    const base = `/hosts/cloud/api/workspaces/${workspace.id}`;
    const { sessionId } = (await (await send('POST', `${base}/sessions`, mutating, {})).json()) as {
      sessionId: string;
    };
    expect(await (await get(base, { cookie })).json()).toEqual({
      workspace: { id: workspace.id, name: 'Lab', root: '/workspace', sessions: [] },
    });
    expect(await (await get(`${base}/history`, { cookie })).json()).toEqual({ sessions: [] });
    expect(await (await get(`${base}/removed`, { cookie })).json()).toEqual({ sessions: [] });
    const patched = await send('PATCH', base, mutating, { instructions: 'x' });
    expect(patched.status).toBe(405);
    expect(await patched.json()).toEqual({ error: 'Workspaces on this Worker cannot be changed yet.' });
    const restarted = await send('POST', `${base}/sessions/${sessionId}/restart`, mutating);
    expect(restarted.status).toBe(501);
    expect(((await restarted.json()) as { error: string }).error).toContain('cannot be restarted');
    const coordinator = await send('POST', '/hosts/cloud/api/coordinators/home', mutating, {
      profile: 'ada',
      name: 'ada',
    });
    expect(coordinator.status).toBe(501);

    expect((await send('DELETE', `${base}?removeSessions=true`, mutating)).status).toBe(204);
    expect((await get(base, { cookie })).status).toBe(404);
    expect((await send('DELETE', base, mutating)).status).toBe(404);
    const storage = await server
      .getWorker()
      .getDurableObjectStorage('PoSessionObject', { name: `${workspace.id}/${sessionId}` });
    expect(
      await storage.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '_cf_%' AND name NOT IN ('sqlite_sequence','__miniflare_do_name')",
      ),
    ).toEqual([]);
    expect((await send('DELETE', `/api/workspaces/default/sessions/${plain.sessionId}`, mutating)).status).toBe(204);
  });
});

describe('signed offline bundle', () => {
  const signedGet = (path: string, headers: Record<string, string> = {}) =>
    signedServer.fetch(`${ORIGIN}${path}`, { headers, redirect: 'manual' });

  it('the build script signs only the web shell and bakes in the marker the Worker uses', () => {
    // selfHost.ts SELF_HOST_META, which this test cannot import (poOwnerObject needs cloudflare:workers).
    expect(SELF_HOST_META).toBe('<meta name="po-self-host" content="1">');
    expect(signed.manifest.revision).toBe(REVISION);
    // The plugin composition is signed with the shell, so a paired service worker can serve it too.
    expect(signed.manifest.assets.map((asset) => asset.path)).toEqual([
      '/assets/app.js',
      '/index.html',
      '/plugins/slots/mcp.js',
    ]);
  });

  it('refuses every bundle route without the owner cookie', async () => {
    for (const path of [
      '/bundle-manifest.json',
      `/bundle-assets/${REVISION}/index.html`,
      '/sw.js',
      '/api/compositions',
    ])
      expect((await signedGet(path)).status, path).toBe(401);
    const pair = await signedGet('/pair', { accept: 'text/html' });
    expect(pair.status).toBe(302);
    expect(pair.headers.get('location')).toBe('/api/owner/sign-in');
  });

  it('serves a manifest and bytes the po-web verifier accepts, and refuses tampering', async () => {
    const cookie = await ownerCookie(signedServer);
    const envelope: unknown = await (await signedGet('/bundle-manifest.json', { cookie })).json();
    const verified = await verifySignedBundleManifest(envelope, signed.publicKey, REVISION);
    expect(verified.ok).toBe(true);
    if (!verified.ok) return;
    for (const asset of verified.manifest.assets) {
      const response = await signedGet(`/bundle-assets/${REVISION}${asset.path}`, { cookie });
      expect(response.status, asset.path).toBe(200);
      expect(response.headers.get('content-type')).toBe(asset.contentType);
      const bytes = await response.arrayBuffer();
      expect((await verifyBundleAsset(verified.manifest, asset.path, bytes)).ok, asset.path).toBe(true);
      if (asset.path === '/index.html')
        expect(new TextDecoder().decode(bytes).split('po-self-host').length - 1).toBe(1);
      const tampered = new Uint8Array(bytes.slice(0));
      tampered[0] = (tampered[0] ?? 0) ^ 1;
      expect((await verifyBundleAsset(verified.manifest, asset.path, tampered.buffer)).ok).toBe(false);
    }
    const original = envelope as SignedBundleManifest;
    const tamperedManifest = {
      ...original,
      manifest: {
        ...original.manifest,
        assets: original.manifest.assets.map((asset) => ({ ...asset, sha256: '0'.repeat(64) })),
      },
    };
    expect((await verifySignedBundleManifest(tamperedManifest, signed.publicKey, REVISION)).ok).toBe(false);
    const otherKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' })
      .publicKey.export({ type: 'spki', format: 'der' })
      .toString('base64url');
    expect((await verifySignedBundleManifest(envelope, otherKey, REVISION)).ok).toBe(false);
    // A browser that already holds a newer revision refuses this one.
    expect((await verifySignedBundleManifest(envelope, signed.publicKey, REVISION + 1)).ok).toBe(false);

    for (const path of [
      `/bundle-assets/${REVISION + 1}/index.html`,
      `/bundle-assets/${REVISION}/pwa/sw.js`,
      `/bundle-assets/${REVISION}/bundle-manifest.json`,
      `/bundle-assets/${REVISION}/missing.js`,
    ])
      expect((await signedGet(path, { cookie })).status, path).toBe(404);
    const posted = await signedServer.fetch(`${ORIGIN}/bundle-manifest.json`, {
      method: 'POST',
      headers: { cookie, origin: ORIGIN, ...CSRF },
    });
    expect(posted.status).toBe(405);
  });

  it('serves /sw.js and /pair only for a signed build', async () => {
    const cookie = await ownerCookie(signedServer);
    const worker = await signedGet('/sw.js', { cookie });
    expect(worker.status).toBe(200);
    expect(worker.headers.get('service-worker-allowed')).toBe('/');
    expect(await worker.text()).toBe('self.skipWaiting();');
    const pair = await signedGet('/pair', { cookie, accept: 'text/html' });
    expect(pair.status).toBe(200);
    expect(pair.headers.get('content-security-policy')).toContain("script-src 'nonce-");
    expect(await pair.text()).toContain('data-fragment-trust="1"');
    const shell = await (await signedGet('/', { cookie, accept: 'text/html' })).text();
    expect(shell.split('po-self-host').length - 1).toBe(1);

    const unsigned = await ownerCookie();
    for (const path of ['/sw.js', '/pair', '/bundle-manifest.json', '/bundle-assets/1/index.html'])
      expect((await get(path, { cookie: unsigned, accept: 'text/html' })).status, path).toBe(404);
  });

  it('answers the plugin routes empty, in the web shape: self-host v1 runs no plugins', async () => {
    const cookie = await ownerCookie(signedServer);
    expect(await (await signedGet('/api/compositions', { cookie })).json()).toEqual({ workspaces: [] });
    expect(await (await signedGet('/hosts/cloud/api/compositions', { cookie })).json()).toEqual({ workspaces: [] });
    const plugin = await signedGet(`/api/web-plugins/${'a'.repeat(64)}/1/manifest`, { cookie });
    expect(plugin.status).toBe(404);
    expect(await plugin.json()).toEqual({ error: 'Plugin generation not found.' });
  });

  it.each(['local bucket', 'no bucket'])(
    'serves the Space page with %s: Personal only despite forged caller headers',
    async (binding) => {
      const target = binding === 'local bucket' ? server : signedServer;
      const cookie = await ownerCookie(target);
      const spaces = await target.fetch(ORIGIN + '/hosts/cloud/api/plugins/space/spaces', {
        headers: {
          cookie,
          // A forged remote member of an org: the Worker drops every x-po- header before the owner sees it.
          'x-po-api-caller-locality': 'remote',
          'x-po-api-caller-device-id': 'forged',
          'x-po-api-caller-step-up': 'not-required',
          'x-po-api-caller-federation': JSON.stringify({
            principal: { issuer: 'https://elsewhere', subject: 'someone' },
            org: 'org-a',
            device: { keyId: 'k' },
          }),
        },
      });
      expect(spaces.status, await spaces.clone().text()).toBe(200);
      expect(await spaces.json()).toEqual({
        spaces: [expect.objectContaining({ id: 'personal', kind: 'personal', label: 'Personal' })],
      });
    },
  );

  it('persists hosted settings through the owner filesystem and refuses stale writes', async () => {
    const cookie = await ownerCookie();
    const route = '/hosts/cloud/api/settings/';
    const read = await get(`${route}?key=modes.planning.main.thinking`, { cookie });
    expect(read.status, await read.clone().text()).toBe(200);
    const before = (await read.json()) as { hashes: { host: string } };
    const input = {
      repoRoot: '',
      scope: 'host',
      keyPath: ['modes', 'planning', 'main', 'thinking'],
      value: 'high',
      expectedHash: before.hashes.host,
    };
    const save = () =>
      server.fetch(`${ORIGIN}${route}value`, {
        method: 'PUT',
        headers: { cookie, origin: ORIGIN, ...CSRF, 'content-type': 'application/json' },
        body: JSON.stringify(input),
      });
    const written = await save();
    expect(written.status, await written.clone().text()).toBe(200);
    expect(await written.json()).toMatchObject({
      values: { 'modes.planning.main.thinking': { value: 'high', origin: 'host' } },
    });
    expect((await save()).status).toBe(409);
    const reread = await get(`${route}?key=modes.planning.main.thinking`, { cookie });
    expect(await reread.json()).toMatchObject({
      values: { 'modes.planning.main.thinking': { value: 'high', origin: 'host' } },
    });
  });

  it('refuses cookie-authenticated preset and curated-install writes that lack the CSRF header', async () => {
    const cookie = await ownerCookie();
    const presets = '/hosts/cloud/api/settings/presets';
    const read = await get(presets, { cookie });
    expect(read.status, await read.clone().text()).toBe(200);
    const before = (await read.json()) as { hash: string };
    const name = 'csrf-preset-test';
    const create = (csrf: boolean) =>
      send(
        'PUT',
        `${presets}/create`,
        { cookie, origin: ORIGIN, ...(csrf ? CSRF : {}) },
        { scope: 'host', name, description: 'CSRF fixture.', layers: [], expectedHash: before.hash },
      );
    expect((await create(false)).status).toBe(403);
    // The refused write changed nothing: the file still has the hash it was read with.
    expect(await (await get(presets, { cookie })).json()).toMatchObject({ hash: before.hash });
    const created = await create(true);
    expect(created.status, await created.clone().text()).toBe(200);
    expect(await created.json()).toMatchObject({
      presets: expect.arrayContaining([expect.objectContaining({ name })]),
    });

    // CSRF is checked before activation, and the old hash cannot overwrite the newly created preset.
    const install = (csrf: boolean) =>
      send(
        'POST',
        '/hosts/cloud/api/plugins/marketplace/installs',
        { cookie, origin: ORIGIN, ...(csrf ? CSRF : {}) },
        { layer: 'calendar', scope: 'host', name: '', expectedHash: before.hash },
      );
    expect((await install(false)).status).toBe(403);
    expect((await install(true)).status).toBe(409);
    const catalog = await get('/hosts/cloud/api/plugins/marketplace/catalog', { cookie });
    expect(catalog.status).toBe(200);
    expect(await catalog.json()).toMatchObject({ supportedScopes: ['host'], layers: expect.any(Array) });
  });

  it('activates compiled plugins durably, preserves defaults once and rejects unavailable targets', async () => {
    const cookie = await ownerCookie();
    const presets = '/hosts/cloud/api/settings/presets';
    const base = '/hosts/cloud/api/plugins/marketplace';
    const read = async () =>
      (await (await get(presets, { cookie })).json()) as {
        hash: string;
        defaultPreset: string;
        presets: { name: string; layers: { name: string }[] }[];
      };
    /** A new session's commands; with `whileActive`, also the same session's after that change, read by a new link. */
    const commandsOnBoot = async (whileActive?: () => Promise<void>) => {
      const headers = { cookie, origin: ORIGIN, ...CSRF };
      const created = await send('POST', '/hosts/cloud/api/workspaces/default/sessions', headers, {});
      const { sessionId } = (await created.json()) as { sessionId: string };
      const base = `/hosts/cloud/api/workspaces/default/sessions/${sessionId}`;
      const read = async () => {
        const opened = await upgrade(`${base}/ws`, headers);
        expect(opened.status).toBe(101);
        const socket = opened.webSocket!;
        socket.accept();
        const client = createProtocolClient({
          openLink: async () => webSocketLink(socket as unknown as WebSocketLike),
        });
        try {
          await client.connect();
          const session = await client.get(PoSessionContract, { sessionId });
          const commands = (await session.getCommands()).map(({ name }) => name);
          session.release();
          return commands;
        } finally {
          client.dispose();
        }
      };
      try {
        const commands = await read();
        if (whileActive) {
          await whileActive();
          afterChange = await read();
        }
        return commands;
      } finally {
        await send('DELETE', base, headers);
      }
    };
    let afterChange: string[] = [];
    let view = await read();
    const layers = () => view.presets.find(({ name }) => name === view.defaultPreset)!.layers.map(({ name }) => name);
    const personal = process.env.PO_CLOUDFLARE_PERSONAL === '1';
    const defaults = personal ? ['team', 'browser'] : ['team', 'browser', 'workflow'];
    expect(layers()).toEqual(expect.arrayContaining([...defaults, 'calendar', 'spreadsheet']));
    if (personal) expect(layers()).not.toContain('workflow');
    const removeLayer = async (layer: string) => {
      const removed = await send(
        'PUT',
        `${presets}/remove-layer`,
        { cookie, origin: ORIGIN, ...CSRF },
        { scope: 'host', name: view.defaultPreset, layer, expectedHash: view.hash },
      );
      expect(removed.status, await removed.clone().text()).toBe(200);
      await restartOwner(server);
      view = await read();
      expect(layers()).not.toContain(layer);
    };
    // The one-time Spreadsheets step never brings back a layer the org removed (removeLayer evicts and rereads).
    await removeLayer('spreadsheet');
    // A plugin change reloads the session already running, so its tools match what the web UI reads from presets.
    expect(await commandsOnBoot(() => removeLayer('calendar'))).toContain('loops');
    expect(afterChange).not.toContain('loops');
    const install = (input: object) =>
      send(
        'POST',
        `${base}/installs`,
        { cookie, origin: ORIGIN, ...CSRF },
        {
          layer: 'calendar',
          scope: 'host',
          name: '',
          expectedHash: view.hash,
          ...input,
        },
      );
    let operation: { id: string } | undefined;
    const disabled = await commandsOnBoot(async () => {
      expect((await install({ scope: 'workspace:default' })).status).toBe(400);
      expect((await install({ layer: 'not-compiled' })).status).toBe(422);
      expect((await install({ definition: { packages: ['injected'] } })).status).toBe(400);
      const installed = await install({});
      const body = await installed.text();
      expect(installed.status, body).toBe(200);
      operation = JSON.parse(body) as { id: string };
    });
    expect(disabled).not.toContain('loops');
    expect(disabled).toContain('notify');
    // An install reloads the running session too.
    expect(afterChange).toContain('loops');
    if (!operation) throw new Error('The install did not run.');
    expect(operation).toMatchObject({ layer: 'calendar', state: 'succeeded', membershipCommitted: true });
    expect((await get(`${base}/installs/${operation.id}`, { cookie })).status).toBe(404);
    expect((await send('DELETE', `${base}/installs/${operation.id}`, { cookie, origin: ORIGIN, ...CSRF })).status).toBe(
      404,
    );
    view = await read();
    expect(layers()).toContain('calendar');
    expect(await commandsOnBoot()).toContain('loops');
    for (const layer of defaults) {
      await commandsOnBoot(async () => {
        await removeLayer(layer);
        const disabled = await commandsOnBoot();
        expect(disabled, layer).toContain('notify');
        expect(disabled, layer).toContain('loops');
      });
      const restored = await install({ layer });
      expect(restored.status, await restored.clone().text()).toBe(200);
      expect(await restored.json()).toMatchObject({ layer, state: 'succeeded', membershipCommitted: true });
      await restartOwner(server);
      view = await read();
      expect(layers()).toEqual(expect.arrayContaining([...defaults, 'calendar']));
      const enabled = await commandsOnBoot();
      expect(enabled, layer).toContain('notify');
      expect(enabled, layer).toContain('loops');
    }
    expect((await get('/hosts/cloud/api/workspaces/default/settings/presets', { cookie })).status).toBe(404);
  });

  it('serves durable plugin settings from the owner with authenticated, CSRF-protected writes', async () => {
    const cookie = await ownerCookie();
    const base = '/hosts/cloud/api/plugins/plugin-settings';
    expect((await get(`${base}/view`)).status).toBe(401);
    const before = await get(`${base}/view`, { cookie });
    expect(before.status, await before.clone().text()).toBe(200);
    expect(await before.json()).toMatchObject({ domains: expect.any(Array), plugins: expect.any(Array) });
    const name = 'hosted-plugin-test';
    const change = (method: string, csrf: boolean) =>
      server.fetch(`${ORIGIN}${base}/domains`, {
        method,
        headers: { cookie, origin: ORIGIN, ...(csrf ? CSRF : {}), 'content-type': 'application/json' },
        body: JSON.stringify({ name }),
      });
    expect((await change('POST', false)).status).toBe(403);
    const created = await change('POST', true);
    expect(created.status, await created.clone().text()).toBe(200);
    expect(await created.json()).toMatchObject({
      domains: expect.arrayContaining([expect.objectContaining({ name })]),
    });
    await restartOwner(server);
    expect(await (await get(`${base}/view`, { cookie })).json()).toMatchObject({
      domains: expect.arrayContaining([expect.objectContaining({ name })]),
    });
    expect((await change('DELETE', true)).status).toBe(200);
    expect(await (await get(`${base}/view`, { cookie })).json()).toMatchObject({ domains: [] });
  });

  it('serves real hosted MCP approval settings and a sealed vault without returning values', async () => {
    const cookie = await ownerCookie();
    const settings = '/hosts/cloud/api/plugins/mcp/settings';
    const before = await get(settings, { cookie });
    expect(before.status, await before.clone().text()).toBe(200);
    const saved = await server.fetch(`${ORIGIN}${settings}`, {
      method: 'PUT',
      headers: { cookie, origin: ORIGIN, ...CSRF, 'content-type': 'application/json' },
      body: JSON.stringify({ autoApproveDestructiveTools: true }),
    });
    expect(saved.status, await saved.clone().text()).toBe(200);
    expect(await (await get(settings, { cookie })).json()).toMatchObject({ autoApproveDestructiveTools: true });
    const secret = 'run-owned-vault-secret-not-returned';
    const vault = '/hosts/cloud/api/plugins/vault/entries';
    expect(await (await get(vault, { cookie })).json()).toMatchObject({ protection: 'account', account: true });
    const put = await server.fetch(`${ORIGIN}${vault}`, {
      method: 'PUT',
      headers: { cookie, origin: ORIGIN, ...CSRF, 'content-type': 'application/json' },
      body: JSON.stringify({ namespace: 'test', key: 'hosted', text: secret, expectRevision: null, shared: true }),
    });
    expect(put.status, await put.clone().text()).toBe(200);
    expect(await put.text()).not.toContain(secret);
    const list = await get(vault, { cookie });
    expect(list.status, await list.clone().text()).toBe(200);
    const text = await list.text();
    expect(text).not.toContain(secret);
    expect(JSON.parse(text)).toMatchObject({
      protection: 'account',
      entries: expect.arrayContaining([expect.objectContaining({ namespace: 'test', key: 'hosted', shared: true })]),
    });
  });

  it('serves Settings → Providers from the sealed owner, never lists a key, and an empty profile list', async () => {
    const cookie = await ownerCookie();
    const listed = await get('/hosts/cloud/api/plugins/po/providers', { cookie });
    expect(listed.status).toBe(200);
    const body = await listed.text();
    expect(body).not.toContain(STUB_KEY);
    expect((JSON.parse(body) as { providers: { id: string }[] }).providers).toEqual(
      expect.arrayContaining([expect.objectContaining({ id: 'stub', authenticated: expect.anything() })]),
    );
    const models = (await (await get('/hosts/cloud/api/plugins/po/models', { cookie })).json()) as {
      models: { value: string }[];
    };
    expect(models.models).toEqual(expect.arrayContaining([expect.objectContaining({ value: 'stub/stub-model' })]));
    expect((await get('/hosts/cloud/api/plugins/po/logins/x', { cookie })).status).toBe(404);
    const profiles = await get('/hosts/cloud/api/workspaces/w1/plugins/profile/launch-profiles', { cookie });
    expect(await profiles.json()).toEqual({ profiles: [], readiness: 'ready' });
    // Without PO_ORG_KEY_WRAP the owner refuses rather than store a key it cannot seal.
    const bare = await ownerCookie(signedServer);
    const refused = await signedGet('/hosts/cloud/api/plugins/po/providers', { cookie: bare });
    expect(refused.status).toBe(503);
    expect(await refused.json()).toEqual({ error: 'Org key wrapping secret is not configured' });
  });
  it('reads the release key and revision from the build environment', () => {
    expect(signingKeyFrom({})).toBeUndefined();
    expect(signingKeyFrom({ PO_BUNDLE_SIGNING_KEY: TEST_KEY })).toContain('BEGIN PRIVATE KEY');
    const keyFile = join(TEST_ROOT, 'signing.json');
    writeFileSync(keyFile, JSON.stringify({ privateKey: TEST_KEY }));
    expect(signingKeyFrom({ PO_BUNDLE_SIGNING_KEY_FILE: keyFile })).toContain('BEGIN PRIVATE KEY');
    const rsa = generateKeyPairSync('rsa', {
      modulusLength: 2048,
      privateKeyEncoding: { type: 'pkcs8', format: 'pem' },
      publicKeyEncoding: { type: 'spki', format: 'pem' },
    }).privateKey;
    expect(() => signingKeyFrom({ PO_BUNDLE_SIGNING_KEY: rsa })).toThrow(/P-256/u);
    expect(revisionFrom({}, 1_700_000_000_500)).toBe(1_700_000_000);
    expect(revisionFrom({ PO_BUNDLE_REVISION: '42' })).toBe(42);
    expect(() => revisionFrom({ PO_BUNDLE_REVISION: '0' })).toThrow();
  });
});
