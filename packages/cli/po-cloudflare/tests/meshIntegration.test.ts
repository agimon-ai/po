import { fork } from 'node:child_process';
import { createHash, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { once } from 'node:events';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';

import { identityProofFields, type IdentityProof } from '@agimon-ai/po-core';
import { nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import { type RelayApplicationRequest } from '@agimon-ai/po-mesh';
import { attestationBytes } from '@agimon-ai/po-web-security';
import { signEnvelope } from '@agimon-ai/po-web-security/deviceProof';
import { build } from 'tsdown';
import { afterAll, beforeAll, it, expect, onTestFinished } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';
import { COMPOSED_PACKAGES, WEB_ONLY_PACKAGES } from '../src/composition/composedPackages';
import { listenNode, meshChat } from './support/meshChat';
import { assertMeshChild } from './support/meshChildSource';
import { meshExecutionNode } from './support/meshExecutionNode';
import { meshExecutionSource } from './support/meshExecutionSource';

const out = mkdtempSync(join(tmpdir(), 'mesh-'));
const ROOT = resolve(import.meta.dirname, '..');
const issuer = 'https://cloud.test';
const secretKey = 'byo-never-log-or-store-this-plaintext-secret';
const digest = (value: string | Uint8Array) => createHash('sha256').update(value).digest('base64url');
/** One clock read: two can straddle a millisecond and overshoot a verifier's exact maximum lifetime. */
const validFor = (ms: number, issuedAt = Date.now()) => ({ issuedAt, expiresAt: issuedAt + ms });
interface Person {
  subject: string;
  org: string;
  workspaceId: string;
  cookie: string;
  token: string;
  privateKey: KeyObject;
}
let server: TestHarness;
let email: Server;
let otp = '';
let a: Person;
let b: Person;

async function signup(address: string, ip?: string): Promise<Person> {
  let cookie = '';
  const post = (path: string, body: unknown) =>
    server.fetch(`${issuer}/api/auth/${path}`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        origin: 'po://',
        cookie,
        ...(ip ? { 'cf-connecting-ip': ip } : {}),
      },
      body: JSON.stringify(body),
    });
  const sent = await post('email-otp/send-verification-otp', { email: address, type: 'sign-in' });
  expect(sent.status, await sent.text()).toBe(200);
  const signedIn = await post('sign-in/email-otp', { email: address, otp, name: address });
  expect(signedIn.status, await signedIn.clone().text()).toBe(200);
  cookie = signedIn.headers.get('set-cookie')!.split(';')[0]!;
  const { user } = (await signedIn.json()) as { user: { id: string } };
  const bootstrap = await post('personal-org', { trigger: 'cloud-workspace' });
  expect(bootstrap.status, await bootstrap.clone().text()).toBe(200);
  const { orgId: org, workspaceId } = (await bootstrap.json()) as { orgId: string; workspaceId: string };
  // Personal workspace creation is delivered by the identity outbox, not the signup response.
  expect((await post('test-drain-outbox', {})).status).toBe(200);
  const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const proof = (action: string): IdentityProof => {
    const value: IdentityProof = {
      deviceId: `phone-${user.id}`,
      org,
      publicKey: keys.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
      ...validFor(60_000),
      nonce: crypto.randomUUID(),
      signature: '',
    };
    value.signature = sign(
      'sha256',
      attestationBytes('po/identity-mint/v1', identityProofFields(issuer, user.id, action, value)),
      { key: keys.privateKey, dsaEncoding: 'ieee-p1363' },
    ).toString('base64url');
    return value;
  };
  const enrolled = await post('devices/enroll', proof('enroll'));
  expect(enrolled.status, await enrolled.text()).toBe(200);
  const minted = await post('identity-token', proof('mint'));
  expect(minted.status, await minted.clone().text()).toBe(200);
  const { token } = (await minted.json()) as { token: string };

  return { subject: user.id, org, workspaceId, cookie, token, privateKey: keys.privateKey };
}
function signed(
  person: Person,
  path: string,
  method = 'GET',
  body?: unknown,
  route?: (request: RelayApplicationRequest) => Promise<Response>,
  destinationHostId = 'po-cloud',
) {
  const text = body === undefined ? '' : JSON.stringify(body);
  const match = /^\/api(?:\/network)?\/workspaces\/([^/]+)(?:\/sessions\/([^/]+))?/.exec(path);
  const now = Date.now();
  const envelope = signEnvelope(
    person.privateKey,
    'po/request/v1',
    {
      issuer,
      subject: person.subject,
      tokenHash: digest(person.token),
      deviceKeyId: `phone-${person.subject}`,
      destinationHostId,
      networkId: person.org,
      workspaceId: match?.[1] ?? '',
      ...(match?.[2] ? { sessionId: match?.[2] } : {}),
      method,
      canonicalTarget: path,
      bodyDigest: digest(text),
      nonce: crypto.randomUUID(),
      issuedAt: now,
      expiresAt: now + 60_000,
    },
    nodeWebSecurityCrypto,
  );
  const headers = {
    authorization: `Bearer ${person.token}`,
    'content-type': 'application/json',
    'x-test-envelope': Buffer.from(JSON.stringify(envelope)).toString('base64'),
  };
  const request = {
    url: issuer + path,
    method,
    headers: Object.entries(headers),
    ...(body === undefined ? {} : { body: text }),
  };
  return route ? route(request) : dispatch(request);
}
async function dispatch(request: RelayApplicationRequest) {
  if (new URL(request.url).origin !== issuer) throw new Error('Unexpected destination');
  const response = await server.fetch(request.url, {
    method: request.method,
    headers: Object.fromEntries(request.headers),
    body: request.body,
  });
  return new Response(await response.text(), {
    status: response.status,
    headers: { 'content-type': response.headers.get('content-type') ?? 'application/json' },
  });
}
/** Native and desktop cookie admission: the Po session cookie plus x-po-org, no token or device envelope. */
function cookied(
  person: Person,
  path: string,
  init: { method?: string; body?: unknown; headers?: Record<string, string> } = {},
) {
  return server.fetch(`${issuer}${path}`, {
    method: init.method ?? 'GET',
    headers: { cookie: person.cookie, 'x-po-org': person.org, 'content-type': 'application/json', ...init.headers },
    ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
  });
}
async function renewIdentityToken(person: Person) {
  const proof: IdentityProof = {
    deviceId: `phone-${person.subject}`,
    org: person.org,
    ...validFor(60_000),
    nonce: crypto.randomUUID(),
    signature: '',
  };
  proof.signature = sign(
    'sha256',
    attestationBytes('po/identity-mint/v1', identityProofFields(issuer, person.subject, 'mint', proof)),
    {
      key: person.privateKey,
      dsaEncoding: 'ieee-p1363',
    },
  ).toString('base64url');
  const minted = await server.fetch('/api/auth/identity-token', {
    method: 'POST',
    headers: { cookie: person.cookie, origin: 'po://', 'content-type': 'application/json' },
    body: JSON.stringify(proof),
  });
  expect(minted.status, await minted.clone().text()).toBe(200);
  person.token = ((await minted.json()) as { token: string }).token;
}
// Join through issuer routes. Membership alone grants no session authority.
async function addSessionViewer() {
  const post = (person: Person, action: string, body: unknown) =>
    server.fetch(issuer + '/api/auth/organization/' + action, {
      method: 'POST',
      headers: { cookie: person.cookie, origin: 'po://', 'content-type': 'application/json' },
      body: JSON.stringify(body),
    });
  const invited = await post(a, 'invite-member', {
    organizationId: a.org,
    email: 'cloud-b@example.com',
    role: 'member',
  });
  expect(invited.status).toBe(200);
  const { id: invitationId } = (await invited.json()) as { id: string };
  const accepted = await post(b, 'accept-invitation', { invitationId });
  expect(accepted.status).toBe(200);
  return { ...b, org: a.org };
}
const relayHosts = new Map(
  ['host-a', 'host-b'].map((hostId) => [hostId, generateKeyPairSync('ec', { namedCurve: 'prime256v1' })]),
);
beforeAll(async () => {
  await build({
    cwd: ROOT,
    config: false,
    entry: { worker: 'tests/cloud/worker.ts' },
    outDir: out,
    format: 'esm',
    platform: 'neutral',
    dts: false,
    ...edgeInputOptions([...COMPOSED_PACKAGES, ...WEB_ONLY_PACKAGES]),
    logLevel: 'silent',
  });
  const config = readFileSync(resolve(ROOT, 'wrangler.jsonc'), 'utf8')
    .replace('dist/worker.js', 'worker.js')
    .replace('"directory": "dist/assets"', '"directory": "assets"')
    // The org shelf lives in the bucket, so a session's file tools reach it as deployed Workers do.
    .replace('// "r2_buckets"', '"r2_buckets"')
    // Even an unused Workers AI binding opens a billed remote preview at harness startup.
    .replace('"ai": { "binding": "AI" },', '"vars": { "AI": {} },');
  writeFileSync(join(out, 'wrangler.jsonc'), config);
  mkdirSync(join(out, 'assets'), { recursive: true });
  email = createServer((request, response) => {
    let body = '';
    request.on('data', (chunk: Buffer) => {
      body += chunk.toString();
    });
    request.on('end', () => {
      const { bodyText } = JSON.parse(body) as { bodyText: string };
      otp = /\b\d{6}\b/.exec(bodyText)?.[0] ?? bodyText;
      response.writeHead(202, { 'content-type': 'application/json' });
      response.end('{}');
    });
  });
  await new Promise<void>((done) => email.listen(0, '127.0.0.1', done));
  server = createTestHarness({
    root: out,
    workers: [
      {
        configPath: 'wrangler.jsonc',
        vars: {
          PO_CLOUD_MODE: 'signed-in',
          PO_MESH_CROSS_PERSON_CHAT: 'on',
          PO_MESH_SEALED_RELAY_RPC: 'on',
          PO_MESH_CALLER_FILTERED_DISCOVERY: 'on',
          PO_MESH_SAME_OWNER_EXECUTION: 'on',
          PO_IDENTITY_ISSUER: issuer,
          PO_IDENTITY_JWT_KEY_WRAP: 'cloud-test-identity-wrap-secret-0123456789',
          PO_ORG_KEY_WRAP: 'cloud-test-provider-wrap-secret-0123456789',
          PO_VAULT_KEY: 'Y2xvdWQtdGVzdC1wby12YXVsdC1rZXktMDEyMzQ1Njc=',
          PO_UNSENDBOX_ENDPOINT: `http://127.0.0.1:${(email.address() as AddressInfo).port}`,
          PO_UNSENDBOX_ORGANIZATION_ID: 'test',
          PO_UNSENDBOX_API_KEY: 'test',
          PO_UNSENDBOX_FROM: 'po@example.com',
          // A session socket boots a session; nothing here sends a prompt, so the endpoint is never called.
          PO_DEFAULT_PROVIDER: 'stub',
          PO_DEFAULT_MODEL: 'stub-model',
          PO_PROVIDER_BASE_URL: `http://127.0.0.1:${(email.address() as AddressInfo).port}/v1`,
        },
      },
    ],
  });
  await server.listen();
  a = await signup('cloud-a@example.com');
  b = await signup('cloud-b@example.com');
});
afterAll(async () => {
  await server?.close();
  email?.close();
  rmSync(out, { recursive: true, force: true });
});

interface Snapshot {
  epoch: number;
  hosts: { payload: { hostId: string; publicKey: string; enrollmentGeneration?: number } }[];
}
async function roster(person: Person) {
  const r = await signed(person, '/api/networks/' + a.org + '/roster');
  expect(r.status, await r.clone().text()).toBe(200);
  return ((await r.json()) as { payload: Snapshot }).payload;
}
function chatPost(
  sessionId: string,
  message: string,
  { audienceRevision, participationRevision }: { audienceRevision: number; participationRevision: number },
) {
  const clientRequestId = '00000000-0000-7000-8000-000000000001';
  const expiresAt = Date.now() + 60000;
  const payloadDigest = createHash('sha256')
    .update(
      JSON.stringify([
        sessionId,
        clientRequestId,
        expiresAt,
        audienceRevision,
        participationRevision,
        'people_only',
        message,
        [],
        [],
      ]),
    )
    .digest('hex');
  return {
    clientRequestId,
    expiresAt,
    participationRevision,
    audienceRevision,
    message,
    payloadDigest,
    quotes: [],
    stagedIds: [],
  };
}
async function node(hostId: string, snapshot: Snapshot, wire: string[], localOrigin: string) {
  const { url } = await server.listen();
  const child = fork(join(import.meta.dirname, 'fixtures/meshNode.mjs'), [], { execArgv: [], env: {} });
  onTestFinished(async () => {
    if (child.exitCode === null && child.signalCode === null) {
      const exit = once(child, 'exit');
      child.kill();
      await exit;
    }
  });
  // Fixture control is sequential. No relay frames traverse IPC between Nodes.
  async function next() {
    const abort = new AbortController();
    const stop = () => abort.abort(new Error(hostId + ' exited'));
    child.once('exit', stop);
    try {
      const [message] = await once(child, 'message', {
        signal: AbortSignal.any([abort.signal, AbortSignal.timeout(20000)]),
      });
      return message as { ready?: boolean; error?: string; status: number; body: string; wire: string[] };
    } finally {
      child.off('exit', stop);
    }
  }
  child.send({
    issuer,
    origin: url.origin,
    chatOrigin: hostId === 'host-a' ? localOrigin : undefined,
    executionOrigin: hostId === 'host-b' ? localOrigin : undefined,
    networkId: a.org,
    hostId,
    snapshot,
    privateKey: relayHosts.get(hostId)!.privateKey.export({ type: 'pkcs8', format: 'pem' }),
  });
  expect((await next()).ready).toBe(true);
  return {
    async request(destination: string, request: RelayApplicationRequest) {
      const response = next();
      child.send({ destination, request });
      const result = await response;
      if (result.error) throw new Error(result.error);
      wire.push(...result.wire);
      return new Response(result.body, { status: result.status });
    },
  };
}
it('enforces two-person chat grants and recovers child and workflow receipts across two enrolled Nodes and Cloud', async () => {
  const initial = await roster(a);
  expect(initial.hosts.map((h) => h.payload.hostId)).toContain('po-cloud');
  for (const [hostId, keys] of relayHosts) {
    const now = Date.now();
    // Roster membership alone does not authorize issuer device-key lookups.
    const pairing = {
      issuer,
      subject: a.subject,
      hostId,
      hostPublicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
      deviceKeyId: 'phone-' + a.subject,
      ...validFor(60000, now),
    };
    const enrollment = signEnvelope(
      keys.privateKey,
      'po/hub-enrollment/v1',
      {
        ...pairing,
        devicePublicKey: createPublicKey(a.privateKey).export({ type: 'spki', format: 'der' }).toString('base64url'),
        pairingId: crypto.randomUUID(),
        pairedAt: now,
      },
      nodeWebSecurityCrypto,
    );
    const claim = signEnvelope(
      a.privateKey,
      'po/hub-claim/v1',
      { ...pairing, networkId: a.org, enrollment },
      nodeWebSecurityCrypto,
    );
    const claimed = await cookied(a, '/api/auth/hubs/claim', {
      method: 'POST',
      headers: { origin: 'po://' },
      body: { claim },
    });
    expect(claimed.ok, 'hub claim status ' + claimed.status).toBe(true);
    const entry = signEnvelope(
      a.privateKey,
      'po/roster/v1',
      {
        hostId,
        networkId: a.org,
        owner: { issuer, subject: a.subject },
        publicKey: pairing.hostPublicKey,
        deviceKeyId: pairing.deviceKeyId,
        endpoints: [],
        voter: false,
        issuedAt: now,
        expiresAt: now + 86_400_000,
      },
      nodeWebSecurityCrypto,
    );
    const added = await server.fetch(`/api/networks/${a.org}/hosts`, {
      method: 'POST',
      headers: { cookie: a.cookie, origin: 'po://', 'content-type': 'application/json' },
      body: JSON.stringify({ entry }),
    });
    expect(added.status, await added.clone().text()).toBe(200);
  }
  // Membership advances the issuer epoch. Both relay clients must start from the resulting roster.
  const viewer = await addSessionViewer();
  await renewIdentityToken(viewer);
  await renewIdentityToken(a);
  const snapshot = await roster(a);
  expect(snapshot.epoch).toBeGreaterThan(initial.epoch);
  const wire: string[] = [];
  const chat = await meshChat({
    home: resolve(out, 'host-a'),
    hostId: 'host-a',
    issuer,
    server,
    hostKey: relayHosts.get('host-a')!.privateKey,
    owner: a.subject,
    guest: viewer.subject,
    guestKey: viewer.privateKey,
    org: a.org,
    workspaceId: a.workspaceId,
  });
  const left = await node('host-a', snapshot, wire, chat.origin);
  const providerKey = relayHosts.get('host-b')!.privateKey;
  const host = (id: string) => snapshot.hosts.find((h) => h.payload.hostId === id)?.payload;
  const destination = await meshExecutionNode({
    server,
    issuer,
    networkId: a.org,
    workspaceId: a.workspaceId,
    hostId: 'host-b',
    ownerSubject: a.subject,
    hostKey: (id) => host(id)?.publicKey,
    hostEnrollmentGeneration: (id) => (host(id) ? (host(id)?.enrollmentGeneration ?? 1) : undefined),
    privateKey: providerKey.export({ type: 'pkcs8', format: 'pem' }),
    deviceKeyId: 'phone-' + a.subject,
    ownerDeviceKey: createPublicKey(a.privateKey).export({ type: 'spki', format: 'der' }).toString('base64url'),
  });
  onTestFinished(() => destination.close());
  const right = await node('host-b', snapshot, wire, await listenNode((r) => destination.fetch(r), 'https://po.local'));
  const send = (request: RelayApplicationRequest) => left.request('host-b', request);
  const reverse = (request: RelayApplicationRequest) => right.request('host-a', request);
  await cookied(a, '/api/orgs/' + a.org + '/provider-key', { method: 'POST', body: { apiKey: secretKey } });
  const ids = (view: Snapshot) => view.hosts.map(({ payload }) => payload.hostId);
  expect(ids(snapshot)).toEqual(expect.arrayContaining(['host-a', 'host-b', 'po-cloud']));
  const query = (target: string, method = 'GET', body?: unknown) => signed(viewer, target, method, body, send);
  const visible = await query('/api/networks/' + a.org + '/roster');
  expect(visible.status).toBe(200);
  const viewerRoster = (await visible.json()) as { payload: Snapshot };
  expect(ids(viewerRoster.payload)).toEqual(['po-cloud']);
  const remote = (action: string, body?: unknown) =>
    signed(
      viewer,
      '/api/workspaces/' + a.workspaceId + '/sessions/room/chat/' + action,
      body === undefined ? 'GET' : 'POST',
      body,
      dispatch,
      'host-a',
    );
  expect((await remote('join')).status).toBe(404);
  expect((await chat.share([viewer.subject], [])).status).toBe(200);
  const joinedNode = await remote('join');
  expect(joinedNode.status, await joinedNode.clone().text()).toBe(200);
  expect(await joinedNode.json()).toMatchObject({ level: 'view' });
  const watch = () => remote('observe', { limit: 20 });
  const history = await watch();
  expect(history.status).toBe(200);
  const nodeMessage = 'from Cloud to Node';
  const nodeBody = chatPost('room', nodeMessage, await history.json());
  // Cloud conceals destination errors; verify the actual Node denial too.
  expect((await remote('post', nodeBody)).status).toBe(404);
  expect(chat.postStatuses).toEqual([403]);
  expect((await chat.share([], [viewer.subject])).status).toBe(200);
  expect(await (await remote('join')).json()).toMatchObject({ level: 'interact' });
  expect((await remote('post', nodeBody)).status).toBe(200);
  expect(await (await watch()).json()).toMatchObject({
    events: [{ actorId: JSON.stringify([issuer, viewer.subject]), body: nodeMessage }],
  });
  expect((await chat.share([], [])).status).toBe(200);
  for (const response of [await remote('join'), await watch(), await remote('post', nodeBody)]) {
    expect(response.status).toBe(404);
    expect(await response.text()).not.toContain(nodeMessage);
  }
  expect(chat.promptCount()).toBe(0);
  const sessions = '/api/workspaces/' + a.workspaceId + '/sessions';
  const created = await signed(a, sessions, 'POST', {});
  expect(created.status, await created.clone().text()).toBe(201);
  const { sessionId } = (await created.json()) as { sessionId: string };
  const path = sessions + '/' + sessionId;
  const set = (view: string[], interact: string[]) =>
    signed(a, path + '/access', 'PUT', { visibility: 'private', view, interact }, reverse);
  const join = () => query(path + '/chat/join');
  expect((await join()).status).toBe(404);
  const discover = async () => {
    const response = await query(sessions);
    expect(response.status, await response.clone().text()).toBe(200);
    const list = (await response.json()) as { sessions: { id: string }[] };
    return list.sessions.map((session) => session.id);
  };
  expect(await discover()).not.toContain(sessionId);
  const grant = await set([b.subject], []);
  expect(grant.status, await grant.clone().text()).toBe(200);
  await server.getWorker().evictDurableObject('PoSessionObject', { name: [a.org, a.workspaceId, sessionId].join('/') });
  // One IPC request per child, with both sealed relay directions in flight.
  const [saved, joined] = await Promise.all([signed(a, path + '/access', 'GET', undefined, reverse), join()]);
  expect(saved.status, 'owner access after eviction').toBe(200);
  expect(await saved.json()).toMatchObject({ view: [b.subject] });
  expect(await discover()).toContain(sessionId);

  expect(joined.status, 'view join').toBe(200);
  expect(await joined.json()).toMatchObject({ sessionId, level: 'view' });
  expect((await query(path + '/access', 'PUT', { visibility: 'private', interact: [b.subject] })).status).toBe(403);
  const read = await query(path + '/chat/read', 'POST', { limit: 20 });
  expect(read.status, await read.clone().text()).toBe(200);
  const message = 'hello from a named participant';
  const body = chatPost(sessionId, message, await read.json());
  const post = () => query(path + '/chat/post', 'POST', body);
  expect((await post()).status).toBe(403);
  expect((await set([], [b.subject])).status).toBe(200);
  const interactive = await join();
  expect(interactive.status, 'interact join').toBe(200);
  expect(await interactive.json()).toMatchObject({ level: 'interact' });
  expect(await discover()).toContain(sessionId);
  const posted = await post();
  expect(posted.status, await posted.clone().text()).toBe(200);
  const observed = await signed(a, path + '/chat/observe', 'POST', { limit: 20 }, reverse);
  expect(observed.status, 'owner observe').toBe(200);
  expect(await observed.json()).toMatchObject({
    events: [{ actorId: JSON.stringify([issuer, b.subject]), body: message }],
  });
  expect((await set([], [])).status).toBe(200);
  expect((await join()).status).toBe(404);
  expect((await query(path + '/chat/read', 'POST', { limit: 20 })).status).toBe(404);
  expect((await post()).status).toBe(404);
  expect(await discover()).not.toContain(sessionId);
  for (const destinationHostId of ['host-a', 'host-b']) {
    expect(wire.map((frame) => JSON.parse(frame))).toContainEqual(
      expect.objectContaining({ destinationHostId, sealed: expect.any(Object) }),
    );
  }
  expect(wire.join('')).not.toContain(message);
  expect(wire.join('')).not.toContain(nodeMessage);
  expect(wire.join('')).not.toContain(viewer.token);
  await expect(left.request('unlisted', { url: issuer, headers: [], method: 'GET' })).rejects.toThrow(
    'Relay unavailable',
  );
  await meshExecutionSource({
    server,
    owner: a,
    issuer,
    providerKey,
    signed: (path, method, body) => signed(a, path, method, body),
    node: destination,
  });
  await assertMeshChild({
    server,
    owner: a,
    issuer,
    snapshot,
    sourceKey: relayHosts.get('host-a')!.privateKey,
    request: send,
    node: destination,
    wire,
  });
  const filtered = ids(await roster(viewer));
  expect(filtered).toContain('po-cloud');
  expect(filtered).not.toContain('host-a');
  expect(filtered).not.toContain('host-b');
});
