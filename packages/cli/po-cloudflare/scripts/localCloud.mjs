import { execFileSync, spawn } from 'node:child_process';
import { Console } from 'node:console';
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { createServer } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
// Local end-to-end check of signed-in Po Cloud on Miniflare (`wrangler dev --local`), no Cloudflare account.
// Starts a stub email sender and a stub OpenAI-compatible model, runs the built Worker (dist/worker.js) over
// local HTTPS, then signs in with an email code and drives the native/desktop cookie path:
// personal org, provider key, workspace and session, session socket, one prompt and its streamed reply.
// --self-host instead runs bearer mode (PO_ATTACH_TOKEN, no identity) and drives the browser owner path: the served
// shell and its self-host marker, attach-token sign-in, workspace list, new session, socket prompt, delete, sign-out.
// When PO_BUNDLE_SIGNING_KEY or PO_BUNDLE_SIGNING_KEY_FILE is set (the same key copyShell signed with), --self-host
// also verifies the signed manifest and every shell asset with po-web's verifier, and /sw.js and /pair; without
// a key it checks that those stay off.
// Usage (from packages/cli/po-cloudflare, after `node_modules/.bin/tsdown && node scripts/copyShell.mjs`):
// node scripts/localCloud.mjs [--self-host] [--keep]
import { setDefaultCACertificates } from 'node:tls';

import { createProtocolClient, PoSessionContract, webSocketLink } from '@agimon-ai/po-core/sessionProtocol';
import { verifyBundleAsset, verifySignedBundleManifest } from '@agimon-ai/po-web-security/browser';
import { publicKeyOf } from '@agimon-ai/po-web-security/node';

import { signingKeyFrom } from './signShell.mjs';

const logger = new Console({ stdout: process.stdout, stderr: process.stderr });

// Override with PO_LOCAL_PORT when 8788 (or the stub and inspector ports beside it) are taken.
const PORT = Number(process.env.PO_LOCAL_PORT ?? 8788);
const STUB_PORT = PORT + 2;
const INSPECTOR_PORT = PORT + 3;
const ISSUER = `https://localhost:${PORT}`;
const REPLY = 'hello from the local stub model';
const keep = process.argv.includes('--keep');
const selfHost = process.argv.includes('--self-host');
const ATTACH_TOKEN = 'local-self-host-attach-token-0123456789abcdef';
const root = resolve(import.meta.dirname, '..');
const state = mkdtempSync(join(tmpdir(), 'po-local-cloud-'));
let code = '';

const stub = createServer((request, response) => {
  let body = '';
  request.on('data', (chunk) => (body += chunk));
  request.on('end', () => {
    if (request.url?.endsWith('/messages/send')) {
      code = JSON.parse(body).bodyText.match(/\b\d{6}\b/)?.[0] ?? '';
      // With --keep, other clients (scripts/smoke.mjs) can sign in against this Worker too.
      if (keep) logger.log(`local email code: ${code}`);
      response.writeHead(202, { 'content-type': 'application/json' }).end('{}');
      return;
    }
    const chunk = (delta, finish = null) =>
      `data: ${JSON.stringify({ id: 'c1', object: 'chat.completion.chunk', created: 0, model: 'stub-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
    response.writeHead(200, { 'content-type': 'text/event-stream' });
    response.write(chunk({ role: 'assistant', content: REPLY }));
    response.write(chunk({}, 'stop'));
    response.end('data: [DONE]\n\n');
  });
});
await new Promise((done) => stub.listen(STUB_PORT, '127.0.0.1', done));
const stubOrigin = `http://127.0.0.1:${STUB_PORT}`;

const model = {
  PO_DEFAULT_PROVIDER: 'stub',
  PO_DEFAULT_MODEL: 'stub-model',
  PO_PROVIDER_BASE_URL: `${stubOrigin}/v1`,
};
const vars = selfHost
  ? {
      PO_ATTACH_TOKEN: ATTACH_TOKEN,
      PO_PROVIDER_API_KEY: 'local',
      PO_ORG_KEY_WRAP: 'local-provider-wrap-secret-0123456789abcdef',
      PO_VAULT_KEY: 'bG9jYWwtdGVzdC1wby12YXVsdC1rZXktMDEyMzQ1Njc=',
      ...model,
    }
  : {
      PO_CLOUD_MODE: 'signed-in',
      PO_IDENTITY_ISSUER: ISSUER,
      PO_IDENTITY_JWT_KEY_WRAP: 'local-identity-wrap-secret-0123456789abcdef',
      PO_ORG_KEY_WRAP: 'local-provider-wrap-secret-0123456789abcdef',
      PO_VAULT_KEY: 'bG9jYWwtdGVzdC1wby12YXVsdC1rZXktMDEyMzQ1Njc=',
      PO_UNSENDBOX_ENDPOINT: stubOrigin,
      PO_UNSENDBOX_ORGANIZATION_ID: 'local',
      PO_UNSENDBOX_API_KEY: 'local',
      PO_UNSENDBOX_FROM: 'po@example.com',
      ...model,
    };
// Match the integration fixture: local storage for session purge, no remote AI preview.
// Only trust this run's localhost certificate in the test client.
const cert = join(state, 'localhost.pem');
const key = join(state, 'localhost.key');
execFileSync('openssl', [
  'req',
  '-x509',
  '-newkey',
  'ec',
  '-pkeyopt',
  'ec_paramgen_curve:prime256v1',
  '-nodes',
  '-days',
  '1',
  '-subj',
  '/CN=localhost',
  '-addext',
  'subjectAltName=DNS:localhost',
  '-keyout',
  key,
  '-out',
  cert,
]);
setDefaultCACertificates([readFileSync(cert, 'utf8')]);

const config = join(state, 'wrangler.jsonc');
writeFileSync(
  config,
  readFileSync(join(root, 'wrangler.jsonc'), 'utf8')
    .replace('"dist/worker.js"', JSON.stringify(join(root, 'dist/worker.js')))
    .replace('"dist/assets"', JSON.stringify(join(root, 'dist/assets')))
    .replace('// "r2_buckets"', '"r2_buckets"')
    .replace('"ai": { "binding": "AI" },', '"vars": { "AI": {} },'),
);
const wrangler = spawn(
  join(root, 'node_modules/.bin/wrangler'),
  [
    'dev',
    '--local',
    '--config',
    config,
    '--ip',
    '127.0.0.1',
    '--port',
    String(PORT),
    '--inspector-port',
    String(INSPECTOR_PORT),
    '--local-protocol',
    'https',
    '--https-cert-path',
    cert,
    '--https-key-path',
    key,
    '--persist-to',
    state,
    ...Object.entries(vars).flatMap(([key, value]) => ['--var', `${key}:${value}`]),
  ],
  { cwd: root, stdio: ['ignore', 'pipe', 'pipe'], env: { ...process.env, CI: '1' } },
);
let output = '';
wrangler.stdout.on('data', (data) => (output += data));
wrangler.stderr.on('data', (data) => (output += data));

let failed = false;
const step = (name) => logger.log(`- ${name}`);
const expectStatus = async (response, status, name) => {
  if (response.status !== status) throw new Error(`${name}: expected ${status}, got ${response.status}`);
  return response;
};

/** One prompt over a session socket, checked in the transcript. */
async function promptOverSocket(url, headers, sessionId) {
  const socket = new WebSocket(url, { headers });
  await new Promise((done, fail) => {
    socket.addEventListener('open', done, { once: true });
    socket.addEventListener('error', () => fail(new Error('session socket refused')), { once: true });
  });
  const client = createProtocolClient({ openLink: async () => webSocketLink(socket) });
  await client.connect();
  const session = await client.get(PoSessionContract, { sessionId });
  await session.prompt({ text: 'Say hello', waitFor: 'settled' });
  const page = await session.readTranscriptPage({});
  session.release();
  client.dispose();
  if (!JSON.stringify(page.entries).includes(REPLY)) throw new Error('reply missing from transcript');
}

/** The signed bundle as the PWA service worker reads it, or its absence for an unsigned build. */
async function signedBundle(cookie) {
  const signingKey = signingKeyFrom(process.env);
  const get = (path) => fetch(`${ISSUER}${path}`, { headers: { cookie } });
  if (signingKey === undefined) {
    step('unsigned build: no manifest, no service worker, no /pair');
    for (const path of ['/bundle-manifest.json', '/sw.js', '/pair']) await expectStatus(await get(path), 404, path);
    return;
  }
  step('signed build: manifest and every shell asset verify against the build key, /sw.js and /pair are served');
  const envelope = await (await expectStatus(await get('/bundle-manifest.json'), 200, 'manifest')).json();
  const verified = await verifySignedBundleManifest(envelope, publicKeyOf(signingKey), 1);
  if (!verified.ok) throw new Error(`signed manifest refused: ${verified.failure.code}`);
  const { revision, assets } = verified.manifest;
  for (const asset of assets) {
    const bytes = await (
      await expectStatus(await get(`/bundle-assets/${revision}${asset.path}`), 200, asset.path)
    ).arrayBuffer();
    const result = await verifyBundleAsset(verified.manifest, asset.path, bytes);
    if (!result.ok) throw new Error(`${asset.path} refused: ${result.failure.code}`);
  }
  logger.log(`  ${assets.length} assets verified at revision ${revision}`);
  const worker = await expectStatus(await get('/sw.js'), 200, 'service worker');
  if (worker.headers.get('service-worker-allowed') !== '/') throw new Error('service worker scope header missing');
  const pair = await (await expectStatus(await get('/pair'), 200, 'pair page')).text();
  if (!pair.includes('data-fragment-trust="1"')) throw new Error('pair page is not in fragment-trust mode');
}

/** Bearer-mode self-host, as a browser drives it: the cookie gate, the marked shell, the web UI's REST and socket. */
async function selfHostFlow() {
  step('signed out: a page navigation goes to the sign-in page, the API refuses');
  const page = await fetch(`${ISSUER}/`, { headers: { accept: 'text/html' }, redirect: 'manual' });
  if (page.status !== 302 || page.headers.get('location') !== '/api/owner/sign-in')
    throw new Error(`expected sign-in redirect, got ${page.status}`);
  await expectStatus(await fetch(`${ISSUER}/api/owner/sign-in`), 200, 'sign-in page');
  await expectStatus(await fetch(`${ISSUER}/api/workspaces`), 401, 'signed-out list');
  await expectStatus(await fetch(`${ISSUER}/bundle-manifest.json`), 401, 'signed-out manifest');

  step('attach-token sign-in (Origin and CSRF header as the sign-in page sends them)');
  const signIn = (token, headers = { origin: ISSUER, 'x-po-csrf': '1' }) =>
    fetch(`${ISSUER}/api/owner/session`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...headers },
      body: JSON.stringify({ token }),
    });
  await expectStatus(await signIn('not-the-attach-token-but-long-enough-000'), 401, 'wrong token');
  await expectStatus(await signIn(ATTACH_TOKEN, { origin: ISSUER }), 403, 'missing CSRF header');
  const signedIn = await expectStatus(await signIn(ATTACH_TOKEN), 204, 'sign in');
  const cookie = signedIn.headers.get('set-cookie').split(';')[0];
  if (!cookie.startsWith('__Host-po_owner=')) throw new Error(`unexpected cookie ${cookie}`);
  const owner = (path, init = {}) =>
    fetch(`${ISSUER}${path}`, {
      ...init,
      headers: { cookie, origin: ISSUER, 'x-po-csrf': '1', 'content-type': 'application/json', ...init.headers },
    });

  step('the served po-web shell carries the self-host marker');
  const shell = await (
    await expectStatus(await fetch(`${ISSUER}/`, { headers: { cookie, accept: 'text/html' } }), 200, 'shell')
  ).text();
  if (!shell.includes('<meta name="po-self-host" content="1">'))
    throw new Error('self-host marker missing from the shell');
  const script = /src="(\/assets\/[^"]+\.js)"/.exec(shell)?.[1];
  if (!script) throw new Error('shell names no script');
  await expectStatus(await fetch(`${ISSUER}${script}`, { headers: { cookie } }), 200, 'shell script');
  await expectStatus(await fetch(`${ISSUER}${script}`), 401, 'signed-out shell script');
  await signedBundle(cookie);
  const compositions = await (await expectStatus(await owner('/api/compositions'), 200, 'compositions')).json();
  if (JSON.stringify(compositions) !== '{"workspaces":[]}') throw new Error('compositions are not empty');

  step('workspace list, new session (through the /hosts/cloud prefix the web client uses)');
  const listed = await (await expectStatus(await owner('/hosts/cloud/api/workspaces'), 200, 'list workspaces')).json();
  if (!listed.workspaces.some((workspace) => workspace.id === 'default'))
    throw new Error('default workspace not listed');
  const created = await expectStatus(
    await owner('/hosts/cloud/api/workspaces/default/sessions', {
      method: 'POST',
      body: JSON.stringify({ name: 'Local' }),
    }),
    201,
    'create session',
  );
  const { sessionId } = await created.json();
  const sessions = await (
    await expectStatus(await owner('/hosts/cloud/api/workspaces/default/sessions'), 200, 'list sessions')
  ).json();
  if (!sessions.sessions.some((session) => session.id === sessionId)) throw new Error('new session not listed');

  step('session socket with the owner cookie, prompt, streamed reply');
  await promptOverSocket(
    `wss://localhost:${PORT}/hosts/cloud/api/workspaces/default/sessions/${sessionId}/ws`,
    { cookie, origin: ISSUER },
    sessionId,
  );

  step('delete session, sign out');
  await expectStatus(await owner(`/api/workspaces/default/sessions/${sessionId}`, { method: 'DELETE' }), 204, 'delete');
  await expectStatus(await owner(`/api/workspaces/default/sessions/${sessionId}`), 404, 'deleted session');
  await expectStatus(await owner('/api/owner/session', { method: 'DELETE' }), 204, 'sign out');
  await expectStatus(await owner('/api/workspaces'), 401, 'signed-out cookie');
}

try {
  step('wait for wrangler dev');
  for (let attempt = 0; ; attempt += 1) {
    if (attempt > 120) throw new Error(`wrangler dev did not start:\n${output}`);
    const health = await fetch(`${ISSUER}/healthz`).catch(() => undefined);
    if (health?.ok) break;
    await new Promise((done) => setTimeout(done, 1000));
  }

  if (selfHost) await selfHostFlow();
  else {
    step('email-code sign-in (Origin po://, as the apps send it)');
    const auth = (path, body, cookie = '') =>
      fetch(`${ISSUER}/api/auth/${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'po://', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      });
    const email = 'local@example.com';
    await expectStatus(await auth('email-otp/send-verification-otp', { email, type: 'sign-in' }), 200, 'send code');
    const signedIn = await expectStatus(await auth('sign-in/email-otp', { email, otp: code }), 200, 'sign in');
    const cookie = signedIn.headers.get('set-cookie').split(';')[0];

    step('personal org');
    const personal = await expectStatus(
      await auth('personal-org', { trigger: 'cloud-workspace' }, cookie),
      200,
      'personal org',
    );
    const { organizationId: org, workspaceId } = await personal.json();
    const cloud = (path, init = {}) =>
      fetch(`${ISSUER}${path}`, {
        ...init,
        headers: { cookie, 'x-po-org': org, 'content-type': 'application/json', ...init.headers },
      });

    step('cookie admission: refuse a foreign Origin');
    await expectStatus(
      await cloud('/api/workspaces', { headers: { origin: 'https://evil.example' } }),
      403,
      'foreign origin',
    );

    step('provider key, workspace list, new session');
    await expectStatus(
      await cloud(`/api/orgs/${org}/provider-key`, {
        method: 'POST',
        body: JSON.stringify({ apiKey: 'byo-local-key' }),
      }),
      200,
      'provider key',
    );
    const listed = await (await expectStatus(await cloud('/api/workspaces'), 200, 'list workspaces')).json();
    if (!listed.workspaces.some((workspace) => workspace.id === workspaceId))
      throw new Error('personal workspace not listed');
    const created = await expectStatus(
      await cloud(`/api/workspaces/${workspaceId}/sessions`, {
        method: 'POST',
        body: JSON.stringify({ name: 'Local' }),
      }),
      201,
      'create session',
    );
    const { sessionId } = await created.json();

    step('session socket with cookie + x-po-org, prompt, streamed reply');
    const socket = new WebSocket(`wss://localhost:${PORT}/api/workspaces/${workspaceId}/sessions/${sessionId}/ws`, {
      headers: { cookie, 'x-po-org': org },
    });
    await new Promise((done, fail) => {
      socket.addEventListener('open', done, { once: true });
      socket.addEventListener('error', () => fail(new Error('session socket refused')), { once: true });
    });
    const client = createProtocolClient({ openLink: async () => webSocketLink(socket) });
    await client.connect();
    const session = await client.get(PoSessionContract, { sessionId });
    await session.prompt({ text: 'Say hello', waitFor: 'settled' });
    const page = await session.readTranscriptPage({});
    session.release();
    client.dispose();
    if (!JSON.stringify(page.entries).includes(REPLY)) throw new Error('reply missing from transcript');

    step('delete session');
    await expectStatus(
      await cloud(`/api/workspaces/${workspaceId}/sessions/${sessionId}`, { method: 'DELETE' }),
      204,
      'delete',
    );
    await expectStatus(await cloud(`/api/workspaces/${workspaceId}/sessions/${sessionId}`), 404, 'deleted session');
  }
  logger.log(
    selfHost ? 'PASS local self-host Po end to end on Miniflare' : 'PASS local Po Cloud end to end on Miniflare',
  );
} catch (error) {
  failed = true;
  logger.error(`FAIL ${error instanceof Error ? error.message : String(error)}`);
  logger.error(output.split('\n').slice(-40).join('\n'));
} finally {
  if (!keep) {
    wrangler.kill('SIGTERM');
    stub.close();
    rmSync(state, { recursive: true, force: true });
  } else logger.log(`Still running at ${ISSUER} (state ${state}). Ctrl-C to stop.`);
}
if (!keep) process.exit(failed ? 1 : 0);
