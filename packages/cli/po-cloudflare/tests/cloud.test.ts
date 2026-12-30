import { createHash, createPrivateKey, createPublicKey, generateKeyPairSync, sign, type KeyObject } from 'node:crypto';
import { mkdirSync, mkdtempSync, readFileSync, writeFileSync, rmSync } from 'node:fs';
import { createServer, type Server } from 'node:http';
import type { AddressInfo } from 'node:net';
import { tmpdir } from 'node:os';
import { resolve, join } from 'node:path';

import { GLOBAL_SETTINGS_READ_OPERATION, type FederationEnvelope } from '@agimon-ai/po-core';
import { identityProofFields, type IdentityProof } from '@agimon-ai/po-core';
import { encodePoClientMetadata, PO_CLIENT_METADATA_HEADER } from '@agimon-ai/po-core/clientMetadata';
import type { PoHeadlessToolResult } from '@agimon-ai/po-core/headless';
import {
  createProtocolClient,
  PoSessionContract,
  webSocketLink,
  type WebSocketLike,
} from '@agimon-ai/po-core/sessionProtocol';
import { nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import {
  receiveNetworkFrame,
  createConfigurationService,
  initialState,
  type ConfigurationService,
  voteFields,
  voterChangeFields,
  type ChangeCertificate,
  type Lease,
  type NetworkRelayFrame,
} from '@agimon-ai/po-mesh';
import { VAULT_ACCOUNT_VERSION } from '@agimon-ai/po-vault';
import { createMemoryVault } from '@agimon-ai/po-vault/testing';
import { attestationBytes, type FederationOrgClaims } from '@agimon-ai/po-web-security';
import { signEnvelope, verifyEnvelope, verifyDeviceSignature } from '@agimon-ai/po-web-security/deviceProof';
import { createClientHandshake, createHostHandshake } from '@agimon-ai/po-web-security/nodeSealedChannel';
import type { R2Bucket } from '@cloudflare/workers-types';
import { symmetricDecrypt } from 'better-auth/crypto';
import { build } from 'tsdown';
import { afterAll, afterEach, beforeAll, describe, expect, it, onTestFinished, vi } from 'vitest';
import { createTestHarness, type TestHarness } from 'wrangler';

import { edgeInputOptions } from '../edgeBuild';
import { COMPOSED_PACKAGES, WEB_ONLY_PACKAGES } from '../src/composition/composedPackages';

const out = mkdtempSync(join(tmpdir(), 'phase4-b-cloud-'));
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
const captured: string[] = [];
const spies: ReturnType<typeof vi.spyOn>[] = [];
const offeredTools = new Map<string, string[]>();
let busyResponse: Promise<void> | undefined;
/** Everything a prompt sent the model, by the prompt's own text: the system prompt included. */
const modelInputs = new Map<string, string>();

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
  override?: { workspaceId?: string; sessionId?: string; headers?: Record<string, string> },
) {
  const text = body instanceof Uint8Array ? body : body === undefined ? '' : JSON.stringify(body);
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
      destinationHostId: 'po-cloud',
      networkId: person.org,
      workspaceId: override?.workspaceId ?? match?.[1] ?? '',
      ...(override?.sessionId || match?.[2] ? { sessionId: override?.sessionId ?? match?.[2] } : {}),
      method,
      canonicalTarget: path,
      bodyDigest: digest(text),
      nonce: crypto.randomUUID(),
      issuedAt: now,
      expiresAt: now + 60_000,
    },
    nodeWebSecurityCrypto,
  );
  return server.fetch(`${issuer}${path}`, {
    method,
    headers: {
      authorization: `Bearer ${person.token}`,
      'content-type': 'application/json',
      ...override?.headers,
      'x-test-envelope': Buffer.from(JSON.stringify(envelope)).toString('base64'),
    },
    ...(body === undefined ? {} : { body: text }),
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
// Grants bind the same person and membership generations as the issuer-minted token.
function grantEpochs(person: Person) {
  const { revocation_epoch, orgIncarnation, orgRoleRevision, orgRevocationEpoch } = JSON.parse(
    Buffer.from(person.token.split('.')[1]!, 'base64url').toString(),
  ) as FederationOrgClaims & { revocation_epoch: number };
  return { revocationEpoch: revocation_epoch, orgIncarnation, orgRoleRevision, orgRevocationEpoch };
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
/** Exercise real retirement and rejoin, including the person-wide grant revocation. */
async function removeMembership(person: Person) {
  const identity = await server.getWorker().getDurableObjectStorage('PoIdentityObject', { name: issuer });
  const [row] = await identity.exec(
    'DELETE FROM member WHERE userId=? AND organizationId=? RETURNING id,role,createdAt',
    person.subject,
    person.org,
  );
  if (!row) throw new Error('Missing test membership');
  return async () => {
    await identity.exec(
      'INSERT INTO member (id,organizationId,userId,role,createdAt) VALUES (?,?,?,?,?)',
      row.id,
      person.org,
      person.subject,
      row.role,
      row.createdAt,
    );
    await renewIdentityToken(person);
  };
}

// Create a real second membership; the directory row grants no session authority.
async function addSessionViewer() {
  const identity = await server.getWorker().getDurableObjectStorage('PoIdentityObject', { name: issuer });
  const id = crypto.randomUUID();
  await identity.exec(
    'INSERT INTO member (id,organizationId,userId,role,createdAt) VALUES (?,?,?,?,?)',
    id,
    a.org,
    b.subject,
    'member',
    new Date().toISOString(),
  );
  onTestFinished(async () => {
    await identity.exec('DELETE FROM member WHERE id=?', id);
    // Removing even a temporary membership revokes the person's token across all orgs.
    await renewIdentityToken(b);
  });
  return { ...b, org: a.org };
}
const relayHosts = new Map(
  ['host-a', 'host-b'].map((hostId) => [hostId, generateKeyPairSync('ec', { namedCurve: 'prime256v1' })]),
);
type RelaySocket = NonNullable<Awaited<ReturnType<TestHarness['fetch']>>['webSocket']>;
function nextRelayMessage(socket: RelaySocket): Promise<unknown> {
  return new Promise((resolve, reject) =>
    socket.addEventListener(
      'message',
      (event) => {
        if (typeof event.data !== 'string') {
          reject(new Error('Expected a text frame'));
          return;
        }
        resolve(JSON.parse(event.data));
      },
      { once: true },
    ),
  );
}
function relayClosed(socket: RelaySocket): Promise<number> {
  return new Promise((resolve) => socket.addEventListener('close', (event) => resolve(event.code), { once: true }));
}
async function openRelay(hostId: string) {
  const response = await server.fetch(`/api/networks/${a.org}/relay?hostId=${hostId}`, {
    headers: { upgrade: 'websocket' },
  });
  expect(response.status, response.status === 101 ? '' : await response.text()).toBe(101);
  const socket = response.webSocket!;
  const message = nextRelayMessage(socket);
  socket.accept();
  const challenge = (await message) as { challenge: string; expiresAt: number };
  return { socket, ...challenge };
}
function hostProof(hostId: string, challenge: string) {
  const now = Date.now();
  return signEnvelope(
    relayHosts.get(hostId)!.privateKey,
    'po/host-request/v1',
    {
      networkId: a.org,
      hostId,
      destination: 'po-cloud',
      method: 'RELAY',
      path: `/api/networks/${a.org}/relay`,
      nonce: challenge,
      issuedAt: now,
      expiresAt: now + 60_000,
    },
    nodeWebSecurityCrypto,
  );
}
async function admitRelay(hostId: string) {
  const opened = await openRelay(hostId);
  const admitted = nextRelayMessage(opened.socket);
  opened.socket.send(JSON.stringify(hostProof(hostId, opened.challenge)));
  expect(await admitted).toMatchObject({ admitted: true, hostId });
  return opened.socket;
}
async function networkProbe(input: unknown) {
  return (await server.fetch('/test/network-probe', { method: 'POST', body: JSON.stringify(input) })).json();
}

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
      if (request.url?.includes('/chat/completions')) {
        const input = JSON.parse(body) as {
          messages: { role: string; content: unknown }[];
          tools?: { function: { name: string } }[];
        };
        const latest = input.messages.at(-1);
        const text = latest?.role === 'user' ? JSON.stringify(latest.content) : '';
        if (text) offeredTools.set(text, input.tools?.map((tool) => tool.function.name) ?? []);
        if (text) modelInputs.set(text, JSON.stringify(input.messages));
        const chunk = (delta: object, finish: string | null = null) =>
          `data: ${JSON.stringify({ id: 'cloud', object: 'chat.completion.chunk', model: 'stub-model', choices: [{ index: 0, delta, finish_reason: finish }] })}\n\n`;
        response.writeHead(200, { 'content-type': 'text/event-stream' });
        if (text.includes('cloud-start-proof')) {
          response.write(
            chunk({
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: crypto.randomUUID(),
                  type: 'function',
                  function: {
                    name: 'exec',
                    arguments: JSON.stringify({
                      code: `
                        const peers = await sessions.list();
                        if (!Array.isArray(peers)) throw new Error("Expected peer list");
                        const started = await sessions.start({ name: "Independent work", brief: "Reply briefly." });
                        const state = await sessions.read({ sessionId: started.sessionId });
                        const delivered = await network.send({ to: started.sessionId, text: "Continue carefully." });
                        if (!delivered.delivered) throw new Error("Expected delivery");
                        return { ...started, state, proof: "sessions-namespace-proof" };
                      `,
                    }),
                  },
                },
              ],
            }),
          );
          response.write(chunk({}, 'tool_calls'));
          response.end('data: [DONE]\n\n');
        } else if (/cloud-shelf-write-\w+/u.test(text)) {
          const name = /cloud-shelf-write-\w+/u.exec(text)![0];
          response.write(
            chunk({
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: crypto.randomUUID(),
                  type: 'function',
                  function: {
                    name: 'exec',
                    arguments: JSON.stringify({
                      code: `return await files.write(${JSON.stringify({ path: `/home/po/.po/agent/po-host-artifacts/${name}.txt`, content: name })})`,
                    }),
                  },
                },
              ],
            }),
          );
          response.write(chunk({}, 'tool_calls'));
          response.end('data: [DONE]\n\n');
        } else if (/cloud-scaffold-(write|list)/u.test(text)) {
          const path = /cloud-scaffold-write (\/[\w./-]+)/u.exec(text)?.[1];
          const code = path
            ? `return await files.write(${JSON.stringify({ path, content: 'boilerplate:\n  - name: proof\n' })})`
            : 'return (await scaffold.list()).map((set) => `${set.origin}:${set.id}`).join(",")';
          response.write(
            chunk({
              role: 'assistant',
              tool_calls: [
                {
                  index: 0,
                  id: `${path ? 'write' : 'list'}-${crypto.randomUUID()}`,
                  type: 'function',
                  function: { name: 'exec', arguments: JSON.stringify({ code }) },
                },
              ],
            }),
          );
          response.write(chunk({}, 'tool_calls'));
          response.end('data: [DONE]\n\n');
        } else {
          const finish = () => {
            response.write(chunk({ role: 'assistant', content: 'done' }));
            response.write(chunk({}, 'stop'));
            response.end('data: [DONE]\n\n');
          };
          if (busyResponse && text.includes('cloud-busy-proof')) void busyResponse.then(finish);
          else finish();
        }
      } else {
        const { bodyText } = JSON.parse(body) as { bodyText: string };
        otp = /\b\d{6}\b/.exec(bodyText)?.[0] ?? bodyText;
        response.writeHead(202, { 'content-type': 'application/json' });
        response.end('{}');
      }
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
  for (const method of ['log', 'warn', 'error', 'info', 'debug'] as const) {
    const original = console[method].bind(console);
    spies.push(
      vi.spyOn(console, method).mockImplementation((...args: unknown[]) => {
        captured.push(args.map(String).join(' '));
        original(...args);
      }),
    );
  }
  a = await signup('cloud-a@example.com');
  b = await signup('cloud-b@example.com');
});
// The harness answers a Worker exception as a bare 500; its message is only in the Worker's own logs.
afterEach(({ task }) => {
  if (task.result?.state !== 'fail') return;
  for (const log of server?.getLogs() ?? []) {
    if (
      (log.level === 'error' || log.level === 'warn') &&
      !/Bearer |clientSecret|authorization|cookie/i.test(log.message)
    )
      console.error('[workerd]', log.message.slice(0, 2000));
  }
});
afterAll(async () => {
  for (const spy of spies) spy.mockRestore();
  await server?.close();
  email?.close();
  rmSync(out, { recursive: true, force: true });
});

describe('signed-in Po Cloud tenancy in workerd', () => {
  it('reconciles a durable ordinary prompt across crash, failure and Stop during activation', async () => {
    const person = await signup('receipt@example.com');
    await cookied(person, '/api/orgs/' + person.org + '/provider-key', {
      method: 'POST',
      body: { apiKey: secretKey },
    });
    const path = '/api/workspaces/' + person.workspaceId + '/sessions';
    for (const scenario of ['before-ack', 'crash', 'fail', 'stop']) {
      const created = await cookied(person, path, { method: 'POST', body: {} });
      const { sessionId } = (await created.json()) as { sessionId: string };
      const base = path + '/' + sessionId;
      const lookup = () => cookied(person, base + '/receipts/ordinary-1');
      expect((await lookup()).status).toBe(404);
      const submit = (headers: Record<string, string> = {}) =>
        cookied(person, base + '/submit', {
          method: 'POST',
          headers,
          body: { message: 'hello', clientRequestId: 'ordinary-1' },
        });
      const name = [person.org, person.workspaceId, sessionId].join('/');
      const fixture = async (action: string) =>
        (await (await server.fetch('/test/crash-session?action=' + action, { method: 'POST', body: name })).json()) as {
          entered: boolean;
          submissions: unknown[];
        };
      await fixture('arm');
      let receipt: unknown;
      if (scenario === 'before-ack') {
        const uncertain = await submit({ 'x-test-crash-before-ack': name });
        expect(uncertain.status).toBe(502);
        expect(await uncertain.text()).toBe('');
        const recovered = await lookup();
        expect(recovered.status).toBe(200);
        receipt = await recovered.json();
        expect(receipt).toEqual({ ok: true, receiptId: expect.any(String) });
      } else {
        const response = await submit();
        expect(response.status).toBe(200);
        receipt = await response.json();
        expect(receipt).toEqual({ ok: true, receiptId: expect.any(String) });
        expect(await (await lookup()).json()).toEqual(receipt);
        expect((await fixture('inspect')).entered).toBe(true);
        if (scenario !== 'crash') {
          await fixture(scenario);
          await expect
            .poll(async () => (await fixture('inspect')).submissions, { timeout: 15000 })
            .toEqual([
              expect.objectContaining({
                status: 'unanswered',
                reason: scenario === 'stop' ? 'aborted' : 'context_preparation_failed',
              }),
            ]);
        }
        expect((await server.fetch('/test/crash-session', { method: 'POST', body: name })).status).toBe(204);
      }
      expect(await (await lookup()).json()).toEqual(receipt);
      expect((await submit()).status).toBe(409);
      expect(await fixture('inspect')).toMatchObject({
        entered: false,
        submissions: [{ id: Number((receipt as { receiptId: string }).receiptId) }],
      });
      expect((await cookied(person, base + '/receipts/unknown')).status).toBe(404);
    }
  });

  it('audits shadow admission without dropping network session mounts', async () => {
    const person = await signup('shadow@example.com', '192.0.2.9');
    await cookied(person, '/api/orgs/' + person.org + '/provider-key', { method: 'POST', body: { apiKey: secretKey } });
    const logs = async () => (await (await server.fetch('/test/console')).json()) as string[];
    const start = (await logs()).length;
    const path = '/api/workspaces/' + person.workspaceId + '/sessions';
    const created = await cookied(person, path, { method: 'POST', body: {} });
    const { sessionId } = (await created.json()) as { sessionId: string };
    const response = await cookied(person, path + '/' + sessionId + '/ws', { headers: { upgrade: 'websocket' } });
    expect(response.status).toBe(101);
    const socket = response.webSocket!;
    socket.accept();
    try {
      const lines = (await logs()).slice(start);
      const admissions = lines
        .filter((line) => line.startsWith('{"event":"session.plugin-admission.'))
        .map((line) => JSON.parse(line));
      const names = (...ids: string[]) => ids.map((id) => '@agimon-ai/po-' + id);
      // An unseeded network keeps its legacy membership without a delta or an outage.
      expect(admissions).toEqual([]);
      const mounts = lines
        .filter((line) => line.startsWith('{"event":"test.mount"'))
        .map((line) => JSON.parse(line) as { level: string; packages: string[] });
      const installed = (level: string) =>
        mounts.filter((mount) => mount.level === level).flatMap((mount) => mount.packages);
      expect(installed('host')).toContain('@agimon-ai/po-space');
      expect(installed('session')).toEqual(
        expect.arrayContaining(
          names(
            'read',
            'grep',
            'edit',
            'file-edit',
            'goal',
            'task',
            'autocompact',
            'log',
            'prompt',
            'calendar',
            'mcp',
            'runner',
            'routine',
            'web-search',
          ),
        ),
      );
      for (const name of [...WEB_ONLY_PACKAGES, ...names('voice', 'browse')])
        expect(installed('session')).not.toContain(name);
    } finally {
      socket.close();
    }
  });
  it('serves the advertised device verification page and exchanges approval for an identity session', async () => {
    const post = (path: string, body: object, cookie = '') =>
      server.fetch(`${issuer}/api/auth/${path}`, {
        method: 'POST',
        // Wrangler rewrites the issuer origin in headers. Use the trusted Po client origin in this harness.
        headers: { 'content-type': 'application/json', origin: 'po://', ...(cookie ? { cookie } : {}) },
        body: JSON.stringify(body),
      });
    const started = await post('device/code', { client_id: 'po-desktop' });
    expect(started.status, await started.clone().text()).toBe(200);
    const { device_code, user_code, verification_uri_complete } = (await started.json()) as {
      device_code: string;
      user_code: string;
      verification_uri_complete: string;
    };
    const verification = new URL(verification_uri_complete);
    expect(verification.origin).toBe(issuer);
    expect(verification.pathname).toBe('/api/auth/browser/device');
    expect(verification.searchParams.get('user_code')).toBe(user_code);

    const signedOut = await server.fetch(verification.href, { redirect: 'manual' });
    expect(signedOut.status).toBe(302);
    const signIn = signedOut.headers.get('location')!;
    expect(signIn).toBe(
      `/api/auth/browser/sign-in?next=${encodeURIComponent(verification.pathname + verification.search)}`,
    );
    expect((await server.fetch(`${issuer}${signIn}`)).status).toBe(200);
    const approval = await server.fetch(verification.href, { headers: { cookie: a.cookie }, redirect: 'manual' });
    expect(approval.status).toBe(200);
    expect(await approval.text()).toContain('Allow this Po host?');
    const team = await server.fetch(`${issuer}/api/auth/browser/team?next=/pair`, {
      headers: { cookie: a.cookie },
      redirect: 'manual',
    });
    expect(team.headers.get('location')).toBe('/');

    // Reproduce the approval page's API calls using the browser's session.
    const claim = await server.fetch(`${issuer}/api/auth/device?user_code=${encodeURIComponent(user_code)}`, {
      headers: { cookie: a.cookie },
    });
    expect(claim.status, await claim.text()).toBe(200);
    const approved = await post('device/approve', { userCode: user_code }, a.cookie);
    expect(approved.status, await approved.text()).toBe(200);
    const token = await post('device/token', {
      grant_type: 'urn:ietf:params:oauth:grant-type:device_code',
      device_code,
      client_id: 'po-desktop',
    });
    expect(token.status).toBe(200);
    const cookie = token.headers.get('set-cookie')?.split(';')[0];
    expect(cookie).toBeTruthy();
    expect(cookie).not.toBe(a.cookie);
    const bootstrap = await server.fetch(`${issuer}/api/auth/bootstrap`, { headers: { cookie: cookie! } });
    expect(await bootstrap.json()).toMatchObject({ session: { org: a.org } });
  });

  it('keeps canonical client devices per org and protects offline renames with CSRF', async () => {
    const metadata = encodePoClientMetadata({
      version: 1,
      deviceId: 'registry-phone',
      clientKind: 'ios',
      deviceName: 'Phone',
      nameUpdatedAt: 1,
    });
    const observed = await cookied(a, '/api/client-devices', { headers: { [PO_CLIENT_METADATA_HEADER]: metadata } });
    expect(observed.status).toBe(200);
    expect(
      ((await observed.json()) as { devices: { deviceId: string }[] }).devices.some(
        (device) => device.deviceId === 'registry-phone',
      ),
    ).toBe(true);
    expect((await cookied(b, '/api/client-devices')).status).toBe(200);
    expect(((await (await cookied(b, '/api/client-devices')).json()) as { devices: unknown[] }).devices).toEqual([]);
    expect(
      (await cookied(a, '/api/client-devices/registry-phone', { method: 'PATCH', body: { deviceName: 'Kitchen' } }))
        .status,
    ).toBe(403);
    const renamed = await cookied(a, '/api/client-devices/registry-phone', {
      method: 'PATCH',
      headers: { 'x-po-csrf': '1' },
      body: { deviceName: 'Kitchen' },
    });
    expect(renamed.status, await renamed.clone().text()).toBe(200);
    expect(((await renamed.json()) as { device: { deviceName: string } }).device.deviceName).toBe('Kitchen');
    const canonical = await cookied(a, '/api/client-devices', { headers: { [PO_CLIENT_METADATA_HEADER]: metadata } });
    expect(((await canonical.json()) as { devices: { deviceName: string }[] }).devices[0]?.deviceName).toBe('Kitchen');
    expect((await cookied(a, '/api/client-devices', { headers: { 'x-po-org': b.org } })).status).toBe(403);
  });
  it('negative first: tokens cannot cross organizations, invent allocations or dispatch unsigned REST', async () => {
    expect((await signed(a, `/api/workspaces/${b.workspaceId}/sessions`, 'POST', {})).status).toBe(403);
    expect((await signed(a, `/api/workspaces/${b.workspaceId}/sessions/foreign`)).status).toBe(403);
    expect((await signed(a, `/api/orgs/${b.org}/provider-key`, 'POST', { apiKey: secretKey })).status).toBe(403);
    expect((await signed(a, '/api/workspaces/unallocated/sessions', 'POST', {})).status).toBe(403);
    expect((await signed(a, '/api/workspaces/unallocated/sessions/nope/ws')).status).toBe(403);
    expect(
      (await server.fetch(`${issuer}/api/workspaces`, { headers: { authorization: `Bearer ${a.token}` } })).status,
    ).toBe(403);
  });
  it.each(['metrics?dimension=model&period=week', 'issues', 'usage'])(
    'refuses host log endpoint %s in shared signed-in mode',
    async (endpoint) => {
      // Host log routes are not admitted to the signed-in network object, even for a signed caller.
      const response = await signed(a, `/api/plugins/log/${endpoint}`);
      expect(response.status, await response.clone().text()).toBe(403);
    },
  );
  it('mirrors native workspace/session creation and lists with allocated tenant names', async () => {
    const response = await signed(a, '/api/workspaces', 'POST', { name: 'Cloud workspace' });
    expect(response.status, await response.clone().text()).toBe(201);
    const { workspace } = (await response.json()) as { workspace: { id: string; root: string; name: string } };
    expect(workspace).toMatchObject({ id: expect.any(String), root: expect.any(String), name: 'Cloud workspace' });
    const list = await signed(a, '/api/workspaces');
    expect(await list.json()).toMatchObject({
      workspaces: expect.arrayContaining([expect.objectContaining({ id: workspace.id })]),
    });
    const created = await signed(a, `/api/workspaces/${workspace.id}/sessions`, 'POST', { name: 'Hello' });
    expect(created.status).toBe(201);
    const { sessionId } = (await created.json()) as { sessionId: string };
    expect(await (await signed(a, `/api/workspaces/${workspace.id}/sessions/${sessionId}`)).json()).toMatchObject({
      id: sessionId,
      name: 'Hello',
      attach: 'attached',
      workspaceId: workspace.id,
    });
    expect((await signed(b, `/api/workspaces/${workspace.id}/sessions/${sessionId}`)).status).toBe(403);
  });
  it('binds named Cloud chat to the current membership and revokes live grants', async () => {
    await cookied(a, '/api/orgs/' + a.org + '/provider-key', { method: 'POST', body: { apiKey: secretKey } });
    const viewer = await addSessionViewer();
    await renewIdentityToken(viewer);
    const sessions = '/api/workspaces/' + a.workspaceId + '/sessions';
    const created = await signed(a, sessions, 'POST', {});
    expect(created.status, await created.clone().text()).toBe(201);
    const { sessionId } = (await created.json()) as { sessionId: string };
    const path = sessions + '/' + sessionId;
    const set = (view: string[], interact: string[]) =>
      signed(a, path + '/access', 'PUT', { visibility: 'private', view, interact });
    const join = () => signed(viewer, path + '/chat/join');
    const socket = () => cookied(viewer, path + '/ws', { headers: { upgrade: 'websocket' } });
    expect((await join()).status).toBe(404);
    expect((await socket()).status).toBe(404);
    const grant = await set([b.subject], []);
    expect(grant.status, await grant.clone().text()).toBe(200);
    await server
      .getWorker()
      .evictDurableObject('PoSessionObject', { name: [a.org, a.workspaceId, sessionId].join('/') });
    const saved = await signed(a, path + '/access');
    expect(saved.status, 'owner access after eviction').toBe(200);
    expect(await saved.json()).toMatchObject({ view: [b.subject] });
    const joined = await join();
    expect(joined.status, 'view join').toBe(200);
    expect(await joined.json()).toMatchObject({ sessionId, level: 'view' });
    expect(
      (await signed(viewer, path + '/access', 'PUT', { visibility: 'private', interact: [b.subject] })).status,
    ).toBe(403);
    expect((await signed(viewer, path + '/chat/post', 'POST', {})).status).toBe(403);
    const read = await signed(viewer, path + '/chat/read', 'POST', { limit: 20 });
    expect(read.status, await read.clone().text()).toBe(200);
    const { audienceRevision, participationRevision } = (await read.json()) as {
      audienceRevision: number;
      participationRevision: number;
    };
    expect((await set([], [b.subject])).status).toBe(200);
    const interactive = await join();
    expect(interactive.status, 'interact join').toBe(200);
    expect(await interactive.json()).toMatchObject({ level: 'interact' });
    const clientRequestId = '00000000-0000-7000-8000-000000000001';
    const expiresAt = Date.now() + 60000;
    const message = 'hello from a named participant';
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
    const posted = await signed(viewer, path + '/chat/post', 'POST', {
      clientRequestId,
      expiresAt,
      participationRevision,
      audienceRevision,
      message,
      payloadDigest,
      quotes: [],
      stagedIds: [],
    });
    expect(posted.status, await posted.clone().text()).toBe(200);
    const observed = await signed(a, path + '/chat/observe', 'POST', { limit: 20 });
    expect(observed.status, 'owner observe').toBe(200);
    expect(await observed.json()).toMatchObject({
      events: [{ actorId: JSON.stringify([issuer, b.subject]), body: message }],
    });
    const response = await socket();
    expect(response.status).toBe(101);
    const live = response.webSocket!;
    live.accept();
    const closed = new Promise<number>((resolve) =>
      live.addEventListener('close', (event) => resolve(event.code), { once: true }),
    );
    const client = createProtocolClient({ openLink: async () => webSocketLink(live as unknown as WebSocketLike) });
    await client.connect();
    const session = await client.get(PoSessionContract, { sessionId });
    await expect(session.prompt({ text: 'not a journal post', waitFor: 'settled' })).rejects.toThrow();
    expect((await set([], [])).status).toBe(200);
    expect(await closed).toBe(4403);
    session.release();
    client.dispose();
    expect((await join()).status).toBe(404);
    expect((await set([b.subject], [])).status).toBe(200);
    const rejoin = await removeMembership(viewer);
    await rejoin();
    expect((await join()).status).toBe(404);
    expect((await set([b.subject], [])).status).toBe(200);
    expect((await join()).status).toBe(200);
    await cookied(a, '/api/orgs/' + a.org + '/provider-key', { method: 'DELETE' });
  });
  it("gives a session its creator's Personal folder and the org's Shared shelf, whoever opens it", async () => {
    await cookied(a, `/api/orgs/${a.org}/provider-key`, { method: 'POST', body: { apiKey: secretKey } });
    const created = await cookied(a, `/api/workspaces/${a.workspaceId}/sessions`, { method: 'POST', body: {} });
    expect(created.status, await created.clone().text()).toBe(201);
    const { sessionId } = (await created.json()) as { sessionId: string };
    // The browser claims someone else started it; the network object sends the recorded creator instead.
    const forged = JSON.stringify({ issuer, subject: b.subject, org: a.org });
    const response = await cookied(a, `/api/workspaces/${a.workspaceId}/sessions/${sessionId}/ws`, {
      headers: { upgrade: 'websocket', 'x-po-session-starter': forged },
    });
    expect(response.status, response.status === 101 ? '' : await response.text()).toBe(101);
    const socket = response.webSocket!;
    socket.accept();
    const client = createProtocolClient({ openLink: async () => webSocketLink(socket as unknown as WebSocketLike) });
    await client.connect();
    const session = await client.get(PoSessionContract, { sessionId });
    let rejoin: (() => Promise<void>) | undefined;

    try {
      await session.prompt({ text: 'cloud-space-proof', waitFor: 'settled' });
      await session.prompt({ text: 'cloud-shelf-write-member', waitFor: 'settled' });
      // Losing membership now closes the whole session, not just the Shared shelf.
      rejoin = await removeMembership(a);
      await expect(session.prompt({ text: 'cloud-shelf-write-removed', waitFor: 'settled' })).rejects.toThrow();
    } finally {
      await rejoin?.();
      session.release();
      client.dispose();
      await cookied(a, `/api/orgs/${a.org}/provider-key`, { method: 'DELETE' });
    }
    expect([...offeredTools.entries()].find(([text]) => text.includes('cloud-shelf-write-member'))?.[1]).toContain(
      'exec',
    );
    const { PO_ARTIFACTS } = (await server.getWorker().getEnv()) as { PO_ARTIFACTS: R2Bucket };
    const shelved = (await PO_ARTIFACTS.list()).objects.map((object) => object.key);
    expect(shelved.filter((key) => key.endsWith('/shelf/cloud-shelf-write-member.txt'))).toHaveLength(1);
    expect(shelved.filter((key) => key.includes('cloud-shelf-write-removed'))).toEqual([]);
    const sent = [...modelInputs.entries()].find(([text]) => text.includes('cloud-space-proof'))?.[1] ?? '';
    const personKey = (subject: string) =>
      createHash('sha256')
        .update(JSON.stringify([issuer, subject]))
        .digest('hex');
    expect(sent).toContain('@space:personal/');
    expect(sent).toContain(`po-space/users/${personKey(a.subject)}`);
    expect(sent).not.toContain(personKey(b.subject));
    expect(sent).toContain('@space:shared/');
    // Shared is the org's shelf the session already had, so earlier moves there need no migration.
    expect(sent).toMatch(/\(`@space:shared\/<path>`\): [^\\]*\/po-host-artifacts\\n/u);
  });
  it('refuses to boot a session whose recorded starter is damaged, rather than hand it the org shelf', async () => {
    const created = await cookied(a, `/api/workspaces/${a.workspaceId}/sessions`, { method: 'POST', body: {} });
    expect(created.status, await created.clone().text()).toBe(201);
    const { sessionId } = (await created.json()) as { sessionId: string };
    const network = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    const [{ starter: recorded }] = await network.exec<{ starter: string }>(
      'SELECT starter FROM cloud_session_starters WHERE session=?',
      sessionId,
    );
    const wake = async () =>
      (await (
        await server.fetch('/test/calendar-wake', {
          method: 'POST',
          body: JSON.stringify({ org: a.org, workspaceId: a.workspaceId, sessionId }),
        })
      ).json()) as { woke?: true; error?: string };
    const damaged = [
      ['{not json', /JSON/u],
      [JSON.stringify({ issuer, subject: a.subject, org: b.org }), /^Invalid session starter\.$/u],
      [JSON.stringify({ issuer, org: a.org }), /^Invalid session starter\.$/u],
    ] as const;
    for (const [row, refusal] of damaged) {
      await network.exec('UPDATE cloud_session_starters SET starter=? WHERE session=?', row, sessionId);
      // A socket forwards the recorded row as the first starter header; a Calendar wake reads it with no header.
      const socket = await cookied(a, `/api/workspaces/${a.workspaceId}/sessions/${sessionId}/ws`, {
        headers: { upgrade: 'websocket' },
      });
      expect(socket.status).toBe(404);
      expect((await wake()).error).toMatch(refusal);
    }
    // The same wake boots once the recorded starter is whole again.
    await network.exec('UPDATE cloud_session_starters SET starter=? WHERE session=?', recorded, sessionId);
    await cookied(a, `/api/orgs/${a.org}/provider-key`, { method: 'POST', body: { apiKey: secretKey } });
    try {
      expect(await wake()).toEqual({ woke: true });
    } finally {
      await cookied(a, `/api/orgs/${a.org}/provider-key`, { method: 'DELETE' });
    }
  });
  it('keeps one winner for competing shelf moves and exclusive board creates', async () => {
    const raced = (await (await server.fetch('/test/shelf-race', { method: 'POST' })).json()) as {
      moves: (number | string)[];
      shelf: string;
      sources: boolean[];
      creates: (number | string)[];
      board: string;
      boardFiles: string[];
    };
    const winner = raced.moves.indexOf('moved');
    expect(
      raced.moves.filter((move) => move === 'moved'),
      JSON.stringify(raced),
    ).toHaveLength(1);
    expect(raced.moves, JSON.stringify(raced)).toContain(409);
    // The winner's file is on the shelf, and the loser keeps its own, untouched.
    expect(raced.shelf).toBe(['race-a', 'race-b'][winner]);
    expect(raced.sources).toEqual(winner === 0 ? [false, true] : [true, false]);
    expect(raced.creates, JSON.stringify(raced)).toEqual(expect.arrayContaining(['created', 409]));
    expect(raced.board).toBe(['race-a', 'race-b'][raced.creates.indexOf('created')]);
    expect(raced.boardFiles).toEqual(['race.canvas.json']);
  });
  it(
    "fires a session's new-session event into a session that keeps its owner's starter and may message its owner",
    { timeout: 120_000 },
    async () => {
      // Org b, whose Calendar no other test lists, so the event it leaves behind changes no other test.
      const p = b;
      const created = await cookied(p, `/api/workspaces/${p.workspaceId}/sessions`, { method: 'POST', body: {} });
      expect(created.status, await created.clone().text()).toBe(201);
      const { sessionId } = (await created.json()) as { sessionId: string };
      const network = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: p.org });
      const starterOf = async (session: string) =>
        (
          await network.exec<{ starter: string }>('SELECT starter FROM cloud_session_starters WHERE session=?', session)
        )[0]?.starter;
      const owned = await starterOf(sessionId);
      expect(JSON.parse(owned!)).toMatchObject({ subject: p.subject, org: p.org });
      // The call the session's calendar namespace makes once its approval is granted.
      const caller = { org: p.org, workspaceId: p.workspaceId, sessionId };
      const owner = { level: 'session', workspaceId: p.workspaceId, sessionId };
      const call = async (method: string, ...args: unknown[]) => {
        const reply = (await (
          await server.fetch('/test/calendar-call', {
            method: 'POST',
            body: JSON.stringify({ caller, request: { owner, method, args } }),
          })
        ).json()) as { ok: boolean; value?: unknown; error?: string };
        expect(reply.ok, reply.error).toBe(true);
        return reply.value;
      };
      await cookied(p, `/api/orgs/${p.org}/provider-key`, { method: 'POST', body: { apiKey: secretKey } });
      try {
        const event = (await call('create', {
          title: 'Calendar starter proof',
          prompt: 'cloud-calendar-fire',
          // An hour out, so only run-now fires it.
          schedule: { kind: 'once', at: Date.now() + 3_600_000, tz: 'UTC' },
          target: { kind: 'newSession', workspaceId: p.workspaceId, cwd: '/workspace' },
        })) as { id: string };
        await call('action', event.id, 'run-now');
        const fired = async () =>
          (
            (await call('history', event.id)) as {
              occurrences: { state: string; sessionId?: string; error?: string }[];
            }
          ).occurrences[0];
        await expect.poll(fired, { timeout: 60_000, interval: 500 }).toMatchObject({ state: 'succeeded' });
        const started = (await fired())!.sessionId!;
        expect(started).not.toBe(sessionId);
        // The fired session was created by the org's network object with its owner's recorded starter.
        expect(await starterOf(started)).toBe(owned);
        // The owner and the session placed for it are linked for messaging, both ways.
        const members = async (self: string) =>
          (await (
            await server.fetch('/test/coordinator', {
              method: 'POST',
              body: JSON.stringify({ org: p.org, workspaceId: p.workspaceId, sessionId: self, action: 'members' }),
            })
          ).json()) as { sessionId: string }[];
        expect(await members(sessionId)).toEqual(
          expect.arrayContaining([expect.objectContaining({ sessionId: started })]),
        );
        expect(await members(started)).toEqual(expect.arrayContaining([expect.objectContaining({ sessionId })]));
        expect([...modelInputs.keys()].some((text) => text.includes('cloud-calendar-fire'))).toBe(true);
      } finally {
        await cookied(p, `/api/orgs/${p.org}/provider-key`, { method: 'DELETE' });
      }
    },
  );
  it('streams device-signed and cookie Space content with conditional headers', async () => {
    const path = '/api/plugins/space/content?space=personal&path=signed.md';
    const bytes = new Uint8Array([255, 0, 128, 1]);
    const create = () => signed(a, path, 'PUT', bytes, { headers: { 'x-create-only': 'true' } });
    const write = await create();
    expect(write.status, await write.text()).toBe(200);
    expect((await create()).status).toBe(409);
    expect((await signed(a, path, 'PUT', bytes, { headers: { 'x-expected-sha256': '0'.repeat(64) } })).status).toBe(
      409,
    );
    const replace = (expected: string) =>
      cookied(a, path, { method: 'PUT', body: 'replacement', headers: { 'x-expected-sha256': expected } });
    expect((await replace('0'.repeat(64))).status).toBe(409);
    expect((await replace(createHash('sha256').update(bytes).digest('hex'))).status).toBe(200);
  });
  it('serves the Space page to a member as themselves, whatever caller the browser claims', async () => {
    const forged = JSON.stringify({ principal: { issuer, subject: b.subject }, org: b.org, device: { keyId: 'x' } });
    const listed = await cookied(a, '/api/plugins/space/spaces', {
      headers: { 'x-po-api-caller-federation': forged, 'x-po-api-caller-locality': 'local' },
    });
    expect(listed.status, await listed.clone().text()).toBe(200);
    expect(((await listed.json()) as { spaces: { id: string }[] }).spaces.map((space) => space.id)).toEqual([
      'personal',
      'shared',
    ]);
    expect((await cookied(a, '/api/plugins/space/?space=personal')).status).toBe(200);
    // Another org's Space page needs membership there. Space creation is not routed.
    expect((await cookied(a, '/api/plugins/space/spaces', { headers: { 'x-po-org': b.org } })).status).toBe(403);
    expect((await cookied(a, '/api/plugins/space/spaces', { method: 'POST', body: {} })).status).toBe(403);
  });
  it("keeps each org's Scaffolds its own and each member's their own, changed as the admitted member", async () => {
    type Sets = {
      scope: string;
      host?: string;
      personal?: boolean;
      sets: { id: string; origin: string; enabled: boolean; hostEnabled?: boolean }[];
    };
    const sets = async (person: Person, headers: Record<string, string> = {}) => {
      const listed = await cookied(person, '/api/plugins/scaffolds/sets', { headers });
      expect(listed.status, await listed.clone().text()).toBe(200);
      return (await listed.json()) as Sets;
    };
    const listed = await sets(a);
    expect(listed).toMatchObject({ scope: 'host', host: 'org', personal: true });
    const id = listed.sets.find((set) => set.origin === 'builtin')!.id;
    const of = async (person: Person) => (await sets(person)).sets.find((set) => set.id === id);
    // The browser claims to be b; the network object forwards the member it admitted instead.
    const forged = JSON.stringify({ principal: { issuer, subject: b.subject }, org: b.org, device: { keyId: 'x' } });
    const toggle = (scope: string, enabled: boolean) =>
      cookied(a, '/api/plugins/scaffolds/sets/enabled', {
        method: 'PUT',
        body: { id, enabled, scope },
        headers: { 'x-po-api-caller-federation': forged },
      });
    const { PO_ARTIFACTS } = (await server.getWorker().getEnv()) as { PO_ARTIFACTS: R2Bucket };
    try {
      const off = await toggle('host', false);
      expect(off.status, await off.clone().text()).toBe(200);
      expect(await of(a)).toMatchObject({ enabled: false, hostEnabled: false });
      // Another org never sees this org's choice.
      expect((await of(b))?.enabled).toBe(true);
      // A member's own level turns back on what their org turned off, for them alone.
      expect((await toggle('personal', true)).status).toBe(200);
      expect(await of(a)).toMatchObject({ enabled: true, hostEnabled: false });
      // Settings live in PoOwnerObject DO authority storage (unreachable by R2/session FS), not R2 settings.json.
      const keys = (await PO_ARTIFACTS.list({ prefix: 'scaffolds/' })).objects.map((object) => object.key);
      expect(keys.filter((key) => key.endsWith('/settings.json'))).toEqual([]);
      expect(keys.filter((key) => key.includes(b.org) || key.includes(b.subject))).toEqual([]);
      // Another org's Scaffolds need membership there.
      expect((await cookied(a, '/api/plugins/scaffolds/sets', { headers: { 'x-po-org': b.org } })).status).toBe(403);
    } finally {
      await toggle('host', true);
      await toggle('personal', true);
    }
  });
  it("lets a session's file tools reach only its starter's sets and, while a member, its org's", async () => {
    await cookied(a, `/api/orgs/${a.org}/provider-key`, { method: 'POST', body: { apiKey: secretKey } });
    const created = await cookied(a, `/api/workspaces/${a.workspaceId}/sessions`, { method: 'POST', body: {} });
    expect(created.status, await created.clone().text()).toBe(201);
    const { sessionId } = (await created.json()) as { sessionId: string };
    const response = await cookied(a, `/api/workspaces/${a.workspaceId}/sessions/${sessionId}/ws`, {
      headers: { upgrade: 'websocket' },
    });
    expect(response.status, response.status === 101 ? '' : await response.text()).toBe(101);
    const socket = response.webSocket!;
    socket.accept();
    const client = createProtocolClient({ openLink: async () => webSocketLink(socket as unknown as WebSocketLike) });
    await client.connect();
    const session = await client.get(PoSessionContract, { sessionId });
    let rejoin: (() => Promise<void>) | undefined;
    const key = (subject: string) =>
      createHash('sha256')
        .update(JSON.stringify([issuer, subject]))
        .digest('hex');
    const write = (folder: string, set: string) =>
      session.prompt({ text: `cloud-scaffold-write /home/po/.po/${folder}/${set}/scaffold.yaml`, waitFor: 'settled' });
    let listed: string[] = [];
    try {
      await write(`scaffold-orgs/${a.org}`, 'proof-org');
      await write(`scaffold-people/${key(a.subject)}`, 'proof-mine');
      await write(`scaffold-orgs/${b.org}`, 'proof-theirs');
      await write(`scaffold-people/${key(b.subject)}`, 'proof-theirs');
      await session.prompt({ text: 'cloud-scaffold-list member', waitFor: 'settled' });
      listed = (await session.readTranscriptPage({})).entries
        .map(
          (entry) =>
            (entry as { message?: PoHeadlessToolResult & { role: string; toolName: string; toolCallId: string } })
              .message,
        )
        .filter(
          (message) =>
            message?.role === 'toolResult' && message.toolName === 'exec' && message.toolCallId.startsWith('list-'),
        )
        .map((message) => JSON.stringify(message));
      rejoin = await removeMembership(a);
      await expect(write('scaffold-orgs/' + a.org, 'proof-removed')).rejects.toThrow();
    } finally {
      await rejoin?.();
      session.release();
      client.dispose();
      await cookied(a, `/api/orgs/${a.org}/provider-key`, { method: 'DELETE' });
    }
    // The session's scaffold namespace reads the same folders its file tools wrote: the starter's and, while a member, the org's.
    expect(listed).toHaveLength(1);
    expect(listed[0]).toContain('host:proof-org');
    expect(listed[0]).toContain('personal:proof-mine');
    expect(listed[0]).not.toContain('proof-theirs');

    const { PO_ARTIFACTS } = (await server.getWorker().getEnv()) as { PO_ARTIFACTS: R2Bucket };
    const keys = (await PO_ARTIFACTS.list({ prefix: 'scaffolds/' })).objects.map((object) => object.key);
    try {
      expect(keys).toEqual(
        expect.arrayContaining([
          `scaffolds/orgs/${a.org}/proof-org/scaffold.yaml`,
          `scaffolds/people/${key(a.subject)}/proof-mine/scaffold.yaml`,
        ]),
      );
      expect(keys.filter((key) => /proof-(theirs|removed)/u.test(key))).toEqual([]);
    } finally {
      await PO_ARTIFACTS.delete(keys.filter((key) => key.includes('/proof-')));
    }
  });
  it('persists scoped coordinators, boots Team capabilities, guards busy replacements and recovers fences', async () => {
    // A separate person also has a separate source IP, preserving the production OTP rate limit.
    const person = await signup('coordinators@cloud.test', '192.0.2.7');
    expect(
      (await cookied(person, '/api/coordinators', { method: 'POST', body: { workspaceId: b.workspaceId } })).status,
    ).toBe(403);
    expect(
      (await cookied(person, '/api/coordinators', { method: 'POST', headers: { 'x-po-org': b.org } })).status,
    ).toBe(403);
    const added = await cookied(person, '/api/coordinators', { method: 'POST', body: {} });
    expect(added.status, await added.clone().text()).toBe(201);
    const home = (await added.json()) as { sessionId: string; created: boolean };
    expect(home.created).toBe(true);
    expect(await (await cookied(person, '/api/coordinators', { method: 'POST', body: {} })).json()).toEqual({
      sessionId: home.sessionId,
      created: false,
    });
    const listed = (await (await cookied(person, '/api/workspaces')).json()) as {
      workspaces: { id: string; kind?: string }[];
    };
    const homeScope = listed.workspaces.find((workspace) => workspace.kind === 'session');
    expect(homeScope).toBeDefined();
    expect(homeScope?.id).not.toBe(person.workspaceId);
    // Cloud has no authority for repository declarations; it keeps the implicit Home hierarchy and its wire shape.
    for (const entry of listed.workspaces) expect(entry).not.toHaveProperty('reportsTo');
    const sessions = async (workspaceId: string) =>
      (
        (await (await cookied(person, `/api/workspaces/${workspaceId}/sessions`)).json()) as {
          sessions: { id: string; sessionProvenance?: string }[];
        }
      ).sessions;
    expect((await sessions(homeScope!.id)).find((session) => session.id === home.sessionId)?.sessionProvenance).toBe(
      'coordinator',
    );
    // Home reaches workspaces without a coordinator; a workspace coordinator is only an explicit add.
    expect((await sessions(person.workspaceId)).some((session) => session.sessionProvenance === 'coordinator')).toBe(
      false,
    );
    expect(
      (await cookied(person, '/api/coordinators', { method: 'POST', body: { workspaceId: person.workspaceId } }))
        .status,
    ).toBe(201);
    const original = (await sessions(person.workspaceId)).find(
      (session) => session.sessionProvenance === 'coordinator',
    )!;
    expect(original).toBeDefined();
    const created = await cookied(person, `/api/workspaces/${person.workspaceId}/sessions`, {
      method: 'POST',
      body: { name: 'Replacement' },
    });
    const replacement = (await created.json()) as { sessionId: string };
    const rolePath = `/api/workspaces/${person.workspaceId}/sessions/${replacement.sessionId}/role`;
    expect((await cookied(person, rolePath, { method: 'POST', body: { coordinator: 'yes' } })).status).toBe(400);
    expect((await cookied(person, rolePath, { method: 'POST', body: { coordinator: true } })).status).toBe(204);
    await cookied(person, `/api/orgs/${person.org}/provider-key`, { method: 'POST', body: { apiKey: secretKey } });
    const settings = async () => {
      const response = await server.fetch('/test/coordinator', {
        method: 'POST',
        body: JSON.stringify({
          org: person.org,
          workspaceId: person.workspaceId,
          sessionId: replacement.sessionId,
          action: 'assistant',
        }),
      });
      expect(response.status, await response.clone().text()).toBe(200);
      return response.json();
    };
    expect(await settings()).toEqual({ bot: {}, revision: 1 });
    const replaced = await sessions(person.workspaceId);
    expect(
      replaced.filter((session) => session.sessionProvenance === 'coordinator').map((session) => session.id),
    ).toEqual([replacement.sessionId]);
    expect(replaced.find((session) => session.id === original.id)?.sessionProvenance).toBeUndefined();
    expect(
      (await cookied(person, rolePath, { method: 'POST', body: { coordinator: false, assistant: true } })).status,
    ).toBe(204);
    expect(await settings()).toEqual({ bot: {}, revision: 1 });
    expect((await cookied(person, rolePath, { method: 'POST', body: { coordinator: true } })).status).toBe(204);
    expect(await settings()).toEqual({ bot: {}, revision: 1 });
    expect((await cookied(person, rolePath, { method: 'POST', body: { coordinator: false } })).status).toBe(204);
    expect(await settings()).toEqual({ revision: 2 });
    expect((await sessions(person.workspaceId)).every((session) => session.sessionProvenance === undefined)).toBe(true);
    const workspace = await cookied(person, '/api/workspaces', { method: 'POST', body: { name: 'New project' } });
    const newScope = (await workspace.json()) as { workspace: { id: string } };
    expect(
      (await sessions(newScope.workspace.id)).filter((session) => session.sessionProvenance === 'coordinator'),
    ).toHaveLength(0);

    // Continue through a real runtime, including the portable Team tool and cross-object capability.
    {
      const home = (await (await cookied(person, '/api/coordinators', { method: 'POST', body: {} })).json()) as {
        sessionId: string;
      };
      await cookied(person, '/api/coordinators', { method: 'POST', body: { workspaceId: person.workspaceId } });
      const workspaces = (await (await cookied(person, '/api/workspaces')).json()) as {
        workspaces: { id: string; kind?: string }[];
      };
      const homeWorkspace = workspaces.workspaces.find((workspace) => workspace.kind === 'session')!.id;
      const sessions = async () =>
        (
          (await (await cookied(person, `/api/workspaces/${person.workspaceId}/sessions`)).json()) as {
            sessions: { id: string; name: string; sessionProvenance?: string }[];
          }
        ).sessions;
      const coordinator = (await sessions()).find((session) => session.sessionProvenance === 'coordinator')!.id;
      const connect = async (id: string) => {
        const response = await cookied(person, `/api/workspaces/${person.workspaceId}/sessions/${id}/ws`, {
          headers: { upgrade: 'websocket' },
        });
        expect(response.status, response.status === 101 ? '' : await response.text()).toBe(101);
        const socket = response.webSocket!;
        socket.accept();
        const client = createProtocolClient({
          openLink: async () => webSocketLink(socket as unknown as WebSocketLike),
        });
        await client.connect();
        return { client, session: await client.get(PoSessionContract, { sessionId: id }) };
      };
      const probe = (workspaceId: string, sessionId: string, action: string, to?: string, message?: string) =>
        server.fetch('/test/coordinator', {
          method: 'POST',
          body: JSON.stringify({ org: person.org, workspaceId, sessionId, action, to, message }),
        });
      const live = await connect(coordinator);
      try {
        await live.session.prompt({ text: 'cloud-start-proof', waitFor: 'settled' });
        const offered = [...offeredTools.entries()].find(([text]) => text.includes('cloud-start-proof'))?.[1];
        expect(offered).toContain('exec');
        expect(offered).not.toContain('start_session');
        expect(offered).not.toContain('intercom');
        const child = (await sessions()).find((session) => session.name === 'Independent work');
        expect(child).toBeDefined();
        expect(child?.sessionProvenance).toBeUndefined();
        const page = await live.session.readTranscriptPage({});
        expect(JSON.stringify(page)).toContain('Started session');
        const result = page.entries
          .map((entry) => (entry as { message?: PoHeadlessToolResult & { role: string; toolName: string } }).message)
          .find((message) => message?.role === 'toolResult' && message.toolName === 'exec');
        expect(result).toBeDefined();
        expect(result?.isError, JSON.stringify(result)).not.toBe(true);
        expect(JSON.stringify(result)).toContain('sessions-namespace-proof');
        expect(await (await probe(homeWorkspace, home.sessionId, 'members')).json()).toEqual(
          expect.arrayContaining([expect.objectContaining({ sessionId: coordinator })]),
        );
        expect(await (await probe(person.workspaceId, coordinator, 'read', child!.id)).json()).toMatchObject({
          live: true,
        });
        expect((await probe(person.workspaceId, coordinator, 'send', child!.id, 'Continue carefully.')).status).toBe(
          200,
        );
        expect((await probe(homeWorkspace, home.sessionId, 'read', child!.id)).status).toBe(403);
        expect((await probe(person.workspaceId, child!.id, 'read', home.sessionId)).status).toBe(403);
        expect((await probe(person.workspaceId, coordinator, 'read', b.workspaceId)).status).toBe(403);
        const replacement = { sessionId: child!.id };
        const role = `/api/workspaces/${person.workspaceId}/sessions/${replacement.sessionId}/role`;
        let finishBusy!: () => void;
        busyResponse = new Promise<void>((resolve) => {
          finishBusy = resolve;
        });
        const busy = live.session.prompt({ text: 'cloud-busy-proof', waitFor: 'settled' });
        const peerText = 'cloud-queued-guidance-proof';
        const received = () => [...offeredTools.keys()].some((text) => text.includes(peerText));
        try {
          await expect
            .poll(() => [...offeredTools.keys()].some((text) => text.includes('cloud-busy-proof')))
            .toBe(true);
          const guidance = await probe(person.workspaceId, child!.id, 'send', coordinator, peerText);
          expect(guidance.status, await guidance.text()).toBe(200);
          expect(received()).toBe(false);
          expect((await cookied(person, role, { method: 'POST', body: { coordinator: true } })).status).toBe(409);
          expect((await sessions()).find((session) => session.id === coordinator)?.sessionProvenance).toBe(
            'coordinator',
          );
        } finally {
          busyResponse = undefined;
          finishBusy();
          await busy;
        }
        await expect.poll(received).toBe(true);
        live.client.disconnect();
        // Autostop leaves each DO's booted hub present but its session dormant. Both sides must still change role.
        await expect
          .poll(async () => (await probe(person.workspaceId, coordinator, 'read', child!.id)).json(), {
            timeout: 10_000,
          })
          .toEqual({ live: false });
        await expect
          .poll(async () => (await probe(homeWorkspace, home.sessionId, 'read', coordinator)).json(), {
            timeout: 10_000,
          })
          .toEqual({ live: false });
        expect((await cookied(person, role, { method: 'POST', body: { coordinator: true } })).status).toBe(204);
        expect(
          (await sessions())
            .filter((session) => session.sessionProvenance === 'coordinator')
            .map((session) => session.id),
        ).toEqual([replacement.sessionId]);
        await server.getWorker().evictDurableObject('PoNetworkObject', { name: person.org });
        expect((await sessions()).find((session) => session.id === replacement.sessionId)?.sessionProvenance).toBe(
          'coordinator',
        );
        const demoted = await connect(coordinator);
        try {
          await demoted.session.prompt({ text: 'cloud-demoted-proof', waitFor: 'settled' });
          const tools = [...offeredTools.entries()].find(([text]) => text.includes('cloud-demoted-proof'))?.[1];
          expect(tools).toBeDefined();
          expect(tools).not.toContain('start_session');
          expect(tools).not.toContain('intercom');
          expect(tools).toContain('exec');
        } finally {
          demoted.session.release();
          demoted.client.dispose();
        }
        const directory = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: person.org });
        const transition = crypto.randomUUID();
        await directory.exec(
          'INSERT INTO cloud_role_transitions (id,active,updated_at) VALUES (?,1,?)',
          transition,
          Date.now(),
        );
        expect(
          await (await probe(person.workspaceId, replacement.sessionId, 'prepare', undefined, transition)).json(),
        ).toEqual({ prepared: true });
        const fenced = await cookied(
          person,
          `/api/workspaces/${person.workspaceId}/sessions/${replacement.sessionId}/ws`,
          { headers: { upgrade: 'websocket' } },
        );
        expect(fenced.status).toBe(503);
        await server.getWorker().evictDurableObject('PoSessionObject', {
          name: `${person.org}/${person.workspaceId}/${replacement.sessionId}`,
        });
        // A cold directory may already have hibernated while the fenced session was evicted.
        // Miniflare can reset the pooled connection on eviction. Retry only this idempotent read.
        const directoryRead = () => cookied(person, '/api/workspaces');
        const warmed = await directoryRead().catch((error: unknown) => {
          if (!(error instanceof Error) || (error.cause as NodeJS.ErrnoException | undefined)?.code !== 'ECONNRESET')
            throw error;
          return directoryRead();
        });
        expect(warmed.status, await warmed.text()).toBe(200);
        await server.getWorker().evictDurableObject('PoNetworkObject', { name: person.org });
        const recovered = await connect(replacement.sessionId);
        try {
          await recovered.session.prompt({ text: 'cloud-recovered-proof', waitFor: 'settled' });
          expect([...offeredTools.entries()].find(([text]) => text.includes('cloud-recovered-proof'))?.[1]).toContain(
            'exec',
          );
        } finally {
          recovered.session.release();
          recovered.client.dispose();
        }
      } finally {
        live.session.release();
        live.client.dispose();
      }
    }
  });
  it('returns a committed id when coordinatorPrompt fails and keeps the durable quota', async () => {
    const person = await signup('prompt-failure@cloud.test', '192.0.2.17');
    const home = (await (await cookied(person, '/api/coordinators', { method: 'POST', body: {} })).json()) as {
      sessionId: string;
    };
    const directory = (await (await cookied(person, '/api/workspaces')).json()) as {
      workspaces: { id: string; kind?: string }[];
    };
    const workspaceId = directory.workspaces.find((workspace) => workspace.kind === 'session')!.id;
    const start = () =>
      server.fetch('/test/coordinator', {
        method: 'POST',
        body: JSON.stringify({
          org: person.org,
          workspaceId,
          sessionId: home.sessionId,
          action: 'start',
          request: { name: 'Failed brief', brief: 'cloud-prompt-failure-proof' },
        }),
      });
    // Node's exact brief cap and copy, refused before a session is created or a start is spent.
    const oversized = await server.fetch('/test/coordinator', {
      method: 'POST',
      body: JSON.stringify({
        org: person.org,
        workspaceId,
        sessionId: home.sessionId,
        action: 'start',
        request: { name: 'Long brief', brief: 'x'.repeat(4_001) },
      }),
    });
    expect(oversized.status).toBe(403);
    expect(((await oversized.json()) as { error: string }).error).toBe(
      'A brief is at most 4000 characters, and this one is 4001. Put the detail in a file and name the file in the brief.',
    );
    const ids = new Set<string>();
    for (let count = 0; count < 5; count++) {
      const response = await start();
      expect(response.status).toBe(200);
      const result = (await response.json()) as { sessionId: string; promptError?: string };
      expect(result.promptError).toContain('Injected initial prompt failure');
      ids.add(result.sessionId);
    }
    expect(ids.size).toBe(5);
    const sessions = (await (await cookied(person, `/api/workspaces/${workspaceId}/sessions`)).json()) as {
      sessions: { id: string }[];
    };
    expect(sessions.sessions).toHaveLength(6); // One Home coordinator and five committed creations, no blind retry.
    expect(sessions.sessions.map((session) => session.id)).toEqual(expect.arrayContaining([...ids]));
    expect((await start()).status).toBe(403);
  });

  it('shares the Cloud coordinator quota across remote and local starts after eviction', async () => {
    const person = await signup('remote-quota@cloud.test', '192.0.2.92');
    const home = (await (await cookied(person, '/api/coordinators', { method: 'POST', body: {} })).json()) as {
      sessionId: string;
    };
    const directory = (await (await cookied(person, '/api/workspaces')).json()) as {
      workspaces: { id: string; kind?: string }[];
    };
    const workspaceId = directory.workspaces.find((workspace) => workspace.kind === 'session')!.id;
    const probe = (message?: string) =>
      server.fetch('/test/coordinator', {
        method: 'POST',
        body: JSON.stringify({
          org: person.org,
          workspaceId,
          sessionId: home.sessionId,
          action: message ? 'reserveRemote' : 'start',
          message,
          request: { name: 'Work', brief: 'cloud-prompt-failure-proof' },
        }),
      });
    for (const id of ['a', 'a', 'b', 'c', 'd']) expect(await (await probe(id)).json()).toBe(workspaceId);
    await server.getWorker().evictDurableObject('PoNetworkObject', { name: person.org });
    expect((await probe()).status).toBe(200);
    expect((await probe('a')).status).toBe(200);
    expect((await probe('e')).status).toBe(403);
    expect((await probe()).status).toBe(403);
  });

  it('Home falls back symmetrically only without an assigned coordinator and can target starts', async () => {
    const person = await signup('fallback@example.com', '192.0.2.8');
    await cookied(person, `/api/orgs/${person.org}/provider-key`, { method: 'POST', body: { apiKey: secretKey } });
    const home = (await (await cookied(person, '/api/coordinators', { method: 'POST', body: {} })).json()) as {
      sessionId: string;
    };
    const directory = (await (await cookied(person, '/api/workspaces')).json()) as {
      workspaces: { id: string; kind?: string }[];
    };
    const homeWorkspace = directory.workspaces.find((workspace) => workspace.kind === 'session')!.id;
    const sessions = async () =>
      (
        (await (await cookied(person, `/api/workspaces/${person.workspaceId}/sessions`)).json()) as {
          sessions: { id: string; sessionProvenance?: string }[];
        }
      ).sessions;
    const addCoordinator = async (workspaceId: string) =>
      (
        (await (await cookied(person, '/api/coordinators', { method: 'POST', body: { workspaceId } })).json()) as {
          sessionId: string;
        }
      ).sessionId;
    const assigned = await addCoordinator(person.workspaceId);
    const ordinary = (await (
      await cookied(person, `/api/workspaces/${person.workspaceId}/sessions`, {
        method: 'POST',
        body: { name: 'Orphan work' },
      })
    ).json()) as { sessionId: string };
    const probe = (workspaceId: string, sessionId: string, action: string, extra: object = {}) =>
      server.fetch('/test/coordinator', {
        method: 'POST',
        body: JSON.stringify({ org: person.org, workspaceId, sessionId, action, ...extra }),
      });
    const start = (workspaceId: string, sessionId: string, target: unknown) =>
      probe(workspaceId, sessionId, 'start', {
        request: { name: 'Targeted work', brief: 'cloud-targeted-brief-proof', workspaceId: target },
      });
    const role = `/api/workspaces/${person.workspaceId}/sessions/${assigned}/role`;
    // A never-booted (dormant) assigned coordinator blocks direct fallback.
    expect((await start(homeWorkspace, home.sessionId, person.workspaceId)).status).toBe(403);
    expect((await probe(homeWorkspace, home.sessionId, 'read', { to: ordinary.sessionId })).status).toBe(403);
    expect((await cookied(person, role, { method: 'POST', body: { coordinator: false } })).status).toBe(204);
    expect(await (await probe(homeWorkspace, home.sessionId, 'members')).json()).toEqual(
      expect.arrayContaining([expect.objectContaining({ sessionId: ordinary.sessionId })]),
    );
    expect(await (await probe(person.workspaceId, ordinary.sessionId, 'members')).json()).toEqual(
      expect.arrayContaining([expect.objectContaining({ sessionId: home.sessionId })]),
    );
    expect(await (await probe(homeWorkspace, home.sessionId, 'read', { to: ordinary.sessionId })).json()).toEqual({
      live: false,
    });
    expect((await probe(person.workspaceId, ordinary.sessionId, 'read', { to: home.sessionId })).status).toBe(200);
    expect((await probe(person.workspaceId, ordinary.sessionId, 'read', { to: assigned })).status).toBe(403);
    expect((await start(person.workspaceId, ordinary.sessionId, person.workspaceId)).status).toBe(403);
    for (const target of [b.workspaceId, 'unallocated', '', 123])
      expect((await start(homeWorkspace, home.sessionId, target)).status).toBe(403);
    const started = await start(homeWorkspace, home.sessionId, person.workspaceId);
    expect(started.status).toBe(200);
    const child = (await started.json()) as { sessionId: string };
    const sibling = (await (
      await cookied(person, '/api/workspaces', {
        method: 'POST',
        body: { name: 'Coordinated sibling' },
      })
    ).json()) as { workspace: { id: string } };
    const siblingCoordinator = await addCoordinator(sibling.workspace.id);
    expect((await start(sibling.workspace.id, siblingCoordinator, person.workspaceId)).status).toBe(403);
    expect((await probe(sibling.workspace.id, siblingCoordinator, 'read', { to: child.sessionId })).status).toBe(403);
    expect(await sessions()).toContainEqual(expect.objectContaining({ id: child.sessionId }));
    await expect
      .poll(() => [...offeredTools.keys()].some((text) => text.includes('cloud-targeted-brief-proof')))
      .toBe(true);
    expect(
      (await probe(homeWorkspace, home.sessionId, 'send', { to: child.sessionId, message: 'Home fallback guidance' }))
        .status,
    ).toBe(200);
    expect(
      (await probe(person.workspaceId, child.sessionId, 'send', { to: home.sessionId, message: 'Fallback reply' }))
        .status,
    ).toBe(200);
    expect((await cookied(person, role, { method: 'POST', body: { coordinator: true } })).status).toBe(204);
    expect((await probe(homeWorkspace, home.sessionId, 'read', { to: child.sessionId })).status).toBe(403);
    expect(
      (await probe(person.workspaceId, child.sessionId, 'send', { to: home.sessionId, message: 'Blocked reply' }))
        .status,
    ).toBe(403);
    expect((await start(homeWorkspace, home.sessionId, person.workspaceId)).status).toBe(403);
    expect((await start(person.workspaceId, assigned, homeWorkspace)).status).toBe(403);
    expect(
      (await cookied(person, `/api/workspaces/${person.workspaceId}/sessions/${assigned}`, { method: 'DELETE' }))
        .status,
    ).toBe(204);
    expect((await probe(homeWorkspace, home.sessionId, 'read', { to: child.sessionId })).status).toBe(200);
    expect((await probe(person.workspaceId, child.sessionId, 'read', { to: home.sessionId })).status).toBe(200);
    // Rejected targets do not spend the successful coordinator's total five starts per hour.
    for (let index = 0; index < 4; index++)
      expect((await start(homeWorkspace, home.sessionId, index === 0 ? undefined : person.workspaceId)).status).toBe(
        200,
      );
    expect((await start(homeWorkspace, home.sessionId, person.workspaceId)).status).toBe(403);
  });
  it('negative first: a session cookie stays in its org, its workspaces and its allowed routes', async () => {
    const status = async (response: Promise<{ status: number }>) => (await response).status;
    expect(await status(cookied(a, '/api/workspaces', { headers: { 'x-po-org': b.org } }))).toBe(403);
    expect(await status(cookied(a, `/api/workspaces/${b.workspaceId}/sessions`))).toBe(403);
    expect(await status(cookied(a, `/api/workspaces/${b.workspaceId}/sessions`, { method: 'POST', body: {} }))).toBe(
      403,
    );
    expect(
      // Bodiless: the local harness intermittently answers 500 when the Worker refuses before reading a POST body.
      await status(cookied(a, `/api/orgs/${b.org}/provider-key`, { method: 'DELETE' })),
    ).toBe(403);
    // Device-signed routes never accept a cookie.
    expect(
      await status(cookied(a, `/api/network/workspaces/${a.workspaceId}/calendar/list`, { method: 'POST', body: {} })),
    ).toBe(403);
    expect(await status(cookied(a, `/api/network/workspaces/${a.workspaceId}/config`))).toBe(403);
    expect(await status(cookied(a, '/api/compositions'))).toBe(403);
    // The org hint is mandatory, a foreign Origin is a cross-site page, and a bad cookie is no caller.
    expect((await server.fetch(`${issuer}/api/workspaces`, { headers: { cookie: a.cookie } })).status).toBe(403);
    expect(await status(cookied(a, '/api/workspaces', { headers: { origin: 'http://127.0.0.1:7533' } }))).toBe(403);
    expect(
      await status(cookied(a, '/api/workspaces', { headers: { cookie: 'better-auth.session_token=forged' } })),
    ).toBe(401);
    // Membership is checked on every request, never cached.
    expect((await cookied(a, '/api/workspaces')).status).toBe(200);
    const restore = await removeMembership(a);
    try {
      expect((await cookied(a, '/api/workspaces')).status).toBe(403);
    } finally {
      await restore();
    }
  });
  it('routes global settings and host discovery to the issuer for members, by cookie or device token', async () => {
    let memberId = '';
    const settings = (
      person: Person,
      org: string,
      init: { method?: string; headers?: Record<string, string>; body?: string } = {},
      hash?: string,
    ) =>
      server.fetch(
        `${issuer}/api/account/settings?org=${org}${hash === undefined ? '' : `&expectedHash=${encodeURIComponent(hash)}&expectedMemberId=${encodeURIComponent(memberId)}`}`,
        { ...init, headers: { cookie: person.cookie, origin: 'po://', ...init.headers } },
      );
    const empty = await settings(a, a.org);
    expect(empty.status, await empty.clone().text()).toBe(200);
    const initial = (await empty.json()) as { hash: string; memberId: string };
    const { hash } = initial;
    memberId = initial.memberId;
    const write = (
      expected: string,
      headers: Record<string, string> = { 'x-po-csrf': '1' },
      body = 'voice:\n  language: en\n',
    ) => settings(a, a.org, { method: 'PUT', headers, body }, expected);
    expect((await write(hash, {})).status).toBe(403);
    // Only portable keys may be global; host-bound keys such as model stay in host settings.
    expect((await write(hash, undefined, 'model: stub-model\n')).status).toBe(400);
    for (const body of [
      'modes: {planning: {main: {model: 42}}}',
      'subagents: {thinking: invalid}',
      'web: {template: 42}',
    ])
      expect((await write(hash, undefined, body)).status, body).toBe(400);
    memberId = 'another-membership';
    expect((await write(hash)).status).toBe(409);
    memberId = initial.memberId;
    const written = await write(hash);
    expect(written.status, await written.clone().text()).toBe(200);
    expect((await write(hash)).status).toBe(409);
    const read = await server.fetch(`${issuer}/api/account/settings?org=${a.org}`, {
      headers: { authorization: `Bearer ${a.token}` },
    });
    expect(await read.json()).toMatchObject({ yaml: 'voice:\n  language: en\n' });
    expect((await settings(b, a.org)).status).toBe(403);

    const visible = await server.fetch(`${issuer}/api/networks/${a.org}/hosts/visible`, {
      headers: { cookie: a.cookie },
    });
    expect(visible.status, await visible.clone().text()).toBe(200);
    expect(await visible.json()).toMatchObject({ networkId: a.org, hosts: expect.any(Array) });
    expect(
      (await server.fetch(`${issuer}/api/networks/${a.org}/hosts/visible`, { headers: { cookie: b.cookie } })).status,
    ).toBe(403);
    const shared = await server.fetch(`${issuer}/api/networks/${a.org}/hosts/absent-host/visibility`, {
      method: 'PUT',
      headers: { cookie: a.cookie, 'x-po-csrf': '1', 'content-type': 'application/json' },
      body: JSON.stringify({ visibility: 'org' }),
    });
    expect(shared.status).toBe(404);
  });
  it('admits a session cookie to workspaces, sessions, socket, delete and the provider key', async () => {
    const created = await cookied(a, '/api/workspaces', { method: 'POST', body: { name: 'Phone workspace' } });
    expect(created.status, await created.clone().text()).toBe(201);
    const { workspace } = (await created.json()) as { workspace: { id: string } };
    expect(await (await cookied(a, '/api/workspaces')).json()).toMatchObject({
      workspaces: expect.arrayContaining([expect.objectContaining({ id: workspace.id, name: 'Phone workspace' })]),
    });
    const session = await cookied(a, `/api/workspaces/${workspace.id}/sessions`, {
      method: 'POST',
      body: { name: 'Chat' },
    });
    expect(session.status).toBe(201);
    const { sessionId } = (await session.json()) as { sessionId: string };
    expect(await (await cookied(a, `/api/workspaces/${workspace.id}/sessions/${sessionId}`)).json()).toMatchObject({
      id: sessionId,
      name: 'Chat',
    });
    const open = () =>
      cookied(a, `/api/workspaces/${workspace.id}/sessions/${sessionId}/ws`, {
        headers: { upgrade: 'websocket', origin: 'po://' },
      });
    // As on Node, a session with no usable model refuses to start; a later attempt retries the boot.
    // The local harness rethrows the object's error where production answers 500.
    const refused = await open().then(
      (response) => response.status,
      (error: unknown) => String(error),
    );
    expect(refused).not.toBe(101);

    const stored = await cookied(a, `/api/orgs/${a.org}/provider-key`, { method: 'POST', body: { apiKey: secretKey } });
    expect(stored.status, await stored.clone().text()).toBe(200);
    const network = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    expect(JSON.stringify(await network.exec('SELECT * FROM provider_credentials'))).not.toContain(secretKey);

    const socket = await open();
    expect(socket.status, socket.status === 101 ? '' : await socket.text()).toBe(101);
    socket.webSocket!.accept();
    socket.webSocket!.close(1000);

    expect((await cookied(a, `/api/orgs/${a.org}/provider-key`, { method: 'DELETE' })).status).toBe(204);
    expect(await network.exec('SELECT * FROM provider_credentials')).toHaveLength(0);

    expect(
      (await cookied(b, `/api/workspaces/${workspace.id}/sessions/${sessionId}`, { method: 'DELETE' })).status,
    ).toBe(403);
    expect(
      (await cookied(a, `/api/workspaces/${workspace.id}/sessions/${sessionId}`, { method: 'DELETE' })).status,
    ).toBe(204);
    expect((await cookied(a, `/api/workspaces/${workspace.id}/sessions/${sessionId}`)).status).toBe(404);
    const purged = await server
      .getWorker()
      .getDurableObjectStorage('PoSessionObject', { name: `${a.org}/${workspace.id}/${sessionId}` });
    expect(
      await purged.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' AND name!='__miniflare_do_name'",
      ),
    ).toEqual([]);
  });
  it.each([false, true])(
    'distinguishes early membership revocation from renewable expiry (removed: %s)',
    async (remove) => {
      const key = await cookied(a, `/api/orgs/${a.org}/provider-key`, { method: 'POST', body: { apiKey: secretKey } });
      expect(key.status).toBe(200);
      const created = await cookied(a, `/api/workspaces/${a.workspaceId}/sessions`, { method: 'POST', body: {} });
      const { sessionId } = (await created.json()) as { sessionId: string };
      const shortened = await server.fetch('/test/short-socket-lifetime', {
        method: 'POST',
        body: JSON.stringify({ org: a.org, workspaceId: a.workspaceId, sessionId }),
      });
      expect(shortened.status).toBe(204);
      const path = '/api/workspaces/' + a.workspaceId + '/sessions/' + sessionId + '/ws';
      const headers = { upgrade: 'websocket', origin: 'po://' };
      // Closing the first tab must leave the shared membership watch running for the second.
      const first = await cookied(a, path, { headers });
      expect(first.status).toBe(101);
      first.webSocket!.accept();
      const start = performance.now();
      const opened = await cookied(a, path, { headers });
      expect(opened.status).toBe(101);
      const socket = opened.webSocket!;
      const closed = new Promise<{ code: number; reason: string; at: number }>((resolve) =>
        socket.addEventListener('close', ({ code, reason }) => resolve({ code, reason, at: performance.now() }), {
          once: true,
        }),
      );
      socket.accept();
      first.webSocket!.close(1000);
      let rejoin: (() => Promise<void>) | undefined;
      try {
        if (remove) rejoin = await removeMembership(a);
        const revoked = performance.now();
        const event = await closed;
        if (remove) {
          expect(event).toMatchObject({ code: 4403, reason: 'access_revoked' });
          expect(event.at - revoked).toBeLessThan(2000);
          expect(event.at).toBeGreaterThan(revoked);
          expect((await cookied(a, path.slice(0, -3))).status).toBe(403);
          expect((await cookied(a, path, { headers })).status).toBe(403);
        } else {
          expect(event).toMatchObject({ code: 4401, reason: 'Reauthenticate' });
          expect(event.at - start).toBeGreaterThanOrEqual(2000);
          expect((await cookied(a, path.slice(0, -3))).status).toBe(200);
        }
      } finally {
        await rejoin?.();
      }
    },
  );
  it('bounds session creation rate and workspace count per org', async () => {
    const network = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    const now = new Date().toISOString();
    for (let index = 0; index < 100; index += 1)
      await network.exec(
        'INSERT INTO cloud_sessions (id,workspace,name,created) VALUES (?,?,?,?)',
        `burst-${index}`,
        a.workspaceId,
        'burst',
        now,
      );
    try {
      expect((await cookied(a, `/api/workspaces/${a.workspaceId}/sessions`, { method: 'POST', body: {} })).status).toBe(
        429,
      );
    } finally {
      await network.exec("DELETE FROM cloud_sessions WHERE id LIKE 'burst-%'");
    }
    const [{ count }] = (await network.exec('SELECT COUNT(*) AS count FROM cloud_workspaces')) as [{ count: number }];
    for (let index = count; index < 100; index += 1)
      await network.exec('INSERT INTO cloud_workspaces (id,org,name) VALUES (?,?,?)', `cap-${index}`, a.org, 'cap');
    try {
      expect((await cookied(a, '/api/workspaces', { method: 'POST', body: {} })).status).toBe(429);
    } finally {
      await network.exec("DELETE FROM cloud_workspaces WHERE id LIKE 'cap-%'");
    }
  });
  it('requires current owner/admin authority and stores neither provider key nor data key plaintext', async () => {
    const sql = await server.getWorker().getDurableObjectStorage('PoIdentityObject', { name: issuer });
    await sql.exec('UPDATE member SET role=? WHERE userId=? AND organizationId=?', 'member', a.subject, a.org);
    await renewIdentityToken(a);
    expect((await signed(a, `/api/orgs/${a.org}/provider-key`, 'POST', { apiKey: secretKey })).status).toBe(403);
    await sql.exec('UPDATE member SET role=? WHERE userId=? AND organizationId=?', 'owner', a.subject, a.org);
    await renewIdentityToken(a);
    const stored = await signed(a, `/api/orgs/${a.org}/provider-key`, 'POST', { apiKey: secretKey });
    expect(stored.status, await stored.clone().text()).toBe(200);
    const network = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    // The compat route imports into the org's sealed provider store under PO_DEFAULT_PROVIDER.
    const rows = await network.exec('SELECT * FROM provider_credentials');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ scope: a.org, provider: 'stub', type: 'api_key' });
    expect(JSON.stringify(rows)).not.toContain(secretKey);
    expect(JSON.stringify(rows)).not.toContain('cloud-test-provider-wrap-secret');
    for (const column of ['wrapped', 'sealed'])
      expect(JSON.parse(rows[0]![column] as string)).toMatchObject({
        iv: expect.any(Array),
        ciphertext: expect.any(Array),
      });
    const created = await signed(a, `/api/workspaces/${a.workspaceId}/sessions`, 'POST', {});
    const { sessionId } = (await created.json()) as { sessionId: string };
    const keyCheck = await server.fetch('/test/key-check', {
      method: 'POST',
      body: JSON.stringify({ org: a.org, workspaceId: a.workspaceId, sessionId, expected: secretKey }),
    });
    expect(await keyCheck.json()).toEqual({ matches: true, provider: 'stub' });
    expect(captured.join('\n')).not.toContain(secretKey);
    expect(JSON.stringify(await (await server.fetch('/test/console')).json())).not.toContain(secretKey);
    expect((await signed(a, `/api/orgs/${a.org}/provider-key`)).status).toBe(404);
  });
  it('serves Settings → Providers to members, keeps writes owner/admin-only and never lists a key', async () => {
    const stored = await cookied(a, `/api/orgs/${a.org}/provider-key`, { method: 'POST', body: { apiKey: secretKey } });
    expect(stored.status).toBe(200);
    const sql = await server.getWorker().getDurableObjectStorage('PoIdentityObject', { name: issuer });
    await sql.exec('UPDATE member SET role=? WHERE userId=? AND organizationId=?', 'member', a.subject, a.org);
    try {
      const listed = await cookied(a, '/api/plugins/po/providers');
      expect(listed.status).toBe(200);
      const body = await listed.text();
      expect(body).not.toContain(secretKey);
      expect((JSON.parse(body) as { providers: { id: string }[] }).providers).toEqual(
        expect.arrayContaining([expect.objectContaining({ id: 'stub' })]),
      );
      expect((await cookied(a, '/api/plugins/po/models')).status).toBe(200);
      expect((await cookied(a, '/api/plugins/po/providers/stub', { method: 'DELETE' })).status).toBe(403);
      expect(
        (await cookied(a, '/api/plugins/po/logins', { method: 'POST', body: { provider: 'anthropic' } })).status,
      ).toBe(403);
    } finally {
      await sql.exec('UPDATE member SET role=? WHERE userId=? AND organizationId=?', 'owner', a.subject, a.org);
      await renewIdentityToken(a);
    }
    // Another org's cookie never reaches this org's providers.
    expect((await cookied(a, '/api/plugins/po/providers', { headers: { 'x-po-org': b.org } })).status).toBe(403);
    const network = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    expect((await cookied(a, '/api/plugins/po/providers/stub', { method: 'DELETE' })).status).toBe(200);
    expect(await network.exec('SELECT * FROM provider_credentials')).toHaveLength(0);
  });
  it('serves Settings → Vault from the org vault: names to members, writes to owners, never a value', async () => {
    const value = 'sk-org-vault-secret-value';
    const entries = '/api/plugins/vault/entries';
    const added = await cookied(a, entries, {
      method: 'PUT',
      body: { namespace: 'github', key: 'token', text: value, expectRevision: null, shared: true },
    });
    expect(added.status).toBe(200);
    expect(await added.text()).not.toContain(value);
    // A cloud host has no device side to write to.
    const device = await cookied(a, entries, {
      method: 'PUT',
      body: { namespace: 'github', key: 'other', text: value, expectRevision: null, shared: false },
    });
    expect(device.status).toBe(409);
    const sql = await server.getWorker().getDurableObjectStorage('PoIdentityObject', { name: issuer });
    expect(await (await cookied(a, entries)).json()).toMatchObject({ canManageVault: true });
    try {
      await sql.exec('UPDATE member SET role=? WHERE userId=? AND organizationId=?', 'admin', a.subject, a.org);
      expect(await (await cookied(a, entries)).json()).toMatchObject({ canManageVault: true });
      await sql.exec('UPDATE member SET role=? WHERE userId=? AND organizationId=?', 'member', a.subject, a.org);
      const listed = await cookied(a, entries);
      expect(listed.status).toBe(200);
      const body = await listed.text();
      expect(body).not.toContain(value);
      expect(JSON.parse(body)).toMatchObject({
        protection: 'account',
        account: true,
        canManageVault: false,
        entries: [{ namespace: 'github', key: 'token', revision: 1, shared: true }],
      });
      const removal = `${entries}?namespace=github&key=token&revision=1&shared=true`;
      expect((await cookied(a, removal, { method: 'DELETE' })).status).toBe(403);
    } finally {
      await sql.exec('UPDATE member SET role=? WHERE userId=? AND organizationId=?', 'owner', a.subject, a.org);
      await renewIdentityToken(a);
    }
    expect((await cookied(a, entries, { headers: { 'x-po-org': b.org } })).status).toBe(403);
    const network = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    expect(JSON.stringify(await network.exec('SELECT * FROM vault_entries'))).not.toContain(value);
    const removal = `${entries}?namespace=github&key=token&revision=1&shared=true`;
    expect((await cookied(a, removal, { method: 'DELETE' })).status).toBe(200);
    expect(await network.exec('SELECT * FROM vault_entries')).toHaveLength(0);
  });
  it('restricts managed Vault secret writes and names to the current org owner', async () => {
    const path = '/api/plugins/vault/entries/secret';
    const value = 'synthetic-vault-test-value';
    const body = {
      environmentId: 'default',
      shared: true,
      expectRevision: null,
      draft: { name: 'TEST', value, sites: 'https://example.test', plugin: 'reports', iosApps: '', macApps: '' },
    };
    const sql = await server.getWorker().getDurableObjectStorage('PoIdentityObject', { name: issuer });
    const role = (next: string) =>
      sql.exec('UPDATE member SET role=? WHERE userId=? AND organizationId=?', next, a.subject, a.org);
    try {
      for (const next of ['admin', 'member']) {
        await role(next);
        expect((await cookied(a, path)).status).toBe(403);
        expect((await cookied(a, path, { method: 'POST', body })).status).toBe(403);
      }
    } finally {
      await role('owner');
      await renewIdentityToken(a);
    }
    expect((await cookied(a, path, { method: 'POST', body, headers: { 'x-po-org': b.org } })).status).toBe(403);
    expect((await cookied(a, path, { method: 'POST', body: { ...body, environmentId: 'unknown' } })).status).toBe(403);
    const network = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    try {
      const saved = await cookied(a, path, { method: 'POST', body });
      expect(saved.status).toBe(200);
      const result = await saved.text();
      expect(result).not.toContain(value);
      expect(JSON.parse(result)).toMatchObject({ revision: 1 });
      const names = await cookied(a, path);
      expect(names.status).toBe(200);
      const listed = await names.text();
      expect(listed).not.toContain(value);
      expect(listed).toContain('TEST');
    } finally {
      await network.exec('DELETE FROM vault_entries WHERE namespace=? AND key=?', 'secrets', 'TEST');
    }
  });
  it('runs an OAuth provider login on the edge, falling back to a pasted code without a loopback server', async () => {
    type Flow = { id: string; status: string; error?: string; prompt?: { id: string; type: string } };
    const read = async (response: { json(): Promise<unknown> }) => ((await response.json()) as { flow: Flow }).flow;
    const promptOf = async (id: string, type: string) => {
      let current: Flow | undefined;
      await vi.waitFor(
        async () => {
          current = await read(await cookied(a, `/api/plugins/po/logins/${id}`));
          expect(current).toMatchObject({ status: 'running', prompt: { type }, pollIntervalMs: 1000 });
        },
        { timeout: 5000, interval: 100 },
      );
      return current!.prompt!;
    };
    const started = await cookied(a, '/api/plugins/po/logins', {
      method: 'POST',
      body: { providerId: 'anthropic', type: 'oauth' },
    });
    expect(started.status, await started.clone().text()).toBe(201);
    const initial = await read(started);
    expect(initial).toMatchObject({ pollIntervalMs: 1000 });
    const { id } = initial;
    const method = await promptOf(id, 'select');
    const answered = await cookied(a, `/api/plugins/po/logins/${id}/answer`, {
      method: 'POST',
      body: { promptId: method.id, value: 'browser' },
    });
    expect(answered.status).toBe(200);
    expect(await read(answered)).toMatchObject({ pollIntervalMs: 1000 });
    // The browser method's callback server cannot start, so the flow asks for the pasted redirect URL.
    await promptOf(id, 'manual_code');
    const cancelled = await read(await cookied(a, `/api/plugins/po/logins/${id}`, { method: 'DELETE' }));
    expect(cancelled).toMatchObject({ status: 'cancelled', pollIntervalMs: 1000 });
  });
  it('keeps URL MCP servers owner/admin-only, write-only for headers, SSRF-checked and capped at 10', async () => {
    const mcpSecret = 'mcp-header-secret-never-listed';
    const path = `/api/orgs/${a.org}/mcp-servers`;
    const docs = {
      name: 'docs',
      url: 'https://mcp.example.com/mcp',
      headers: { authorization: `Bearer ${mcpSecret}` },
    };
    const added = await cookied(a, path, { method: 'POST', body: docs });
    expect(added.status, await added.clone().text()).toBe(201);
    const listed = await cookied(a, path);
    expect(listed.status).toBe(200);
    const text = await listed.text();
    expect(JSON.parse(text)).toEqual({
      servers: [{ name: 'docs', url: 'https://mcp.example.com/mcp', headerNames: ['authorization'] }],
    });
    expect(text).not.toContain(mcpSecret);
    expect(await (await signed(a, path)).json()).toEqual(JSON.parse(text));
    const network = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    expect(JSON.stringify(await network.exec('SELECT * FROM cloud_mcp_servers'))).not.toContain(mcpSecret);

    // SSRF: only public https host names outside the issuer's zone are stored.
    for (const url of [
      'http://mcp.example.com/mcp',
      'https://169.254.169.254/latest/meta-data',
      'https://2130706433/',
      'https://[::1]/mcp',
      'https://localhost/mcp',
      'https://printer.local/mcp',
      'https://tenant.workers.dev/mcp',
      'https://metadata.google.internal/',
      'https://cloud.test/mcp',
      'https://api.cloud.test/mcp',
      'https://user:pass@mcp.example.com/mcp',
    ])
      expect((await cookied(a, path, { method: 'POST', body: { name: 'ssrf', url } })).status, url).toBe(400);
    for (const headers of [{ host: 'evil.example' }, { 'x-bad': 'a\r\nb' }, { 'bad name': 'x' }, { 'x-n': 1 }])
      expect((await cookied(a, path, { method: 'POST', body: { ...docs, headers } })).status).toBe(400);
    expect((await cookied(a, path, { method: 'POST', body: { ...docs, name: 'bad name' } })).status).toBe(400);

    // Cross-org and non-admin callers are refused.
    expect((await cookied(a, `/api/orgs/${b.org}/mcp-servers`)).status).toBe(403);
    expect((await cookied(a, path, { headers: { 'x-po-org': b.org } })).status).toBe(403);
    expect((await signed(a, `/api/orgs/${b.org}/mcp-servers`, 'POST', docs)).status).toBe(403);
    expect((await cookied(b, path)).status).toBe(403);
    const identity = await server.getWorker().getDurableObjectStorage('PoIdentityObject', { name: issuer });
    await identity.exec('UPDATE member SET role=? WHERE userId=? AND organizationId=?', 'member', a.subject, a.org);
    try {
      expect((await cookied(a, path)).status).toBe(403);
      expect((await cookied(a, path, { method: 'POST', body: docs })).status).toBe(403);
    } finally {
      await identity.exec('UPDATE member SET role=? WHERE userId=? AND organizationId=?', 'owner', a.subject, a.org);
      await renewIdentityToken(a);
    }

    // Per-org limit: an eleventh name is refused; replacing an existing one is not.
    for (let index = 1; index < 10; index += 1)
      await network.exec(
        'INSERT INTO cloud_mcp_servers (name,url,header_names,wrapped,sealed) VALUES (?,?,?,?,?)',
        `cap-${index}`,
        'https://mcp.example.com/',
        '[]',
        '{}',
        '{}',
      );
    try {
      expect((await cookied(a, path, { method: 'POST', body: { ...docs, name: 'eleventh' } })).status).toBe(429);
      expect((await cookied(a, path, { method: 'POST', body: docs })).status).toBe(201);
    } finally {
      await network.exec("DELETE FROM cloud_mcp_servers WHERE name LIKE 'cap-%'");
    }
    expect((await cookied(a, `${path}/missing`, { method: 'DELETE' })).status).toBe(404);
  });
  it('hands sessions their org MCP servers only when PO_CLOUD_MCP is on, unsealed and tenant-bound', async () => {
    const created = await cookied(a, `/api/workspaces/${a.workspaceId}/sessions`, { method: 'POST', body: {} });
    const { sessionId } = (await created.json()) as { sessionId: string };
    const check = async (input: Record<string, unknown>) =>
      (
        await server.fetch('/test/mcp-check', {
          method: 'POST',
          body: JSON.stringify({ org: a.org, workspaceId: a.workspaceId, sessionId, ...input }),
        })
      ).json();
    // Flag off (the default): no remote servers service, so po-mcp registers no MCP tools.
    expect(await check({})).toEqual({ bound: false });
    expect(await check({ flag: 'yes' })).toEqual({ bound: false });
    expect(await check({ flag: 'on' })).toEqual({
      bound: true,
      blockedHosts: ['cloud.test'],
      servers: [
        {
          name: 'docs',
          url: 'https://mcp.example.com/mcp',
          headers: { authorization: 'Bearer mcp-header-secret-never-listed' },
        },
      ],
    });
    // Another org's object or another workspace's session is refused.
    expect(await check({ flag: 'on', org: b.org })).toMatchObject({ error: expect.stringMatching(/Unknown session/u) });
    expect(await check({ flag: 'on', workspaceId: b.workspaceId })).toMatchObject({
      error: expect.stringMatching(/Unknown session/u),
    });
    expect(captured.join('\n')).not.toContain('mcp-header-secret-never-listed');
    expect((await cookied(a, `/api/orgs/${a.org}/mcp-servers/docs`, { method: 'DELETE' })).status).toBe(204);
    expect(await check({ flag: 'on' })).toMatchObject({ servers: [] });
  });
  it("shares the sealed org vault across one org's sessions and refuses every other org", async () => {
    const vaultSecret = 'org-vault-value-never-stored-in-plaintext';
    const vaultKey = 'Y2xvdWQtdGVzdC1wby12YXVsdC1rZXktMDEyMzQ1Njc=';
    const open = async (person: Person) => {
      const created = await cookied(person, `/api/workspaces/${person.workspaceId}/sessions`, {
        method: 'POST',
        body: {},
      });
      return ((await created.json()) as { sessionId: string }).sessionId;
    };
    const [first, second, foreign] = [await open(a), await open(a), await open(b)];
    const call = async (sessionId: string, input: Record<string, unknown>, person: Person = a) =>
      (
        await server.fetch('/test/vault-check', {
          method: 'POST',
          body: JSON.stringify({
            org: person.org,
            workspaceId: person.workspaceId,
            sessionId,
            namespace: 'mcp.secret',
            key: 'docs',
            ...input,
          }),
        })
      ).json() as Promise<Record<string, unknown>>;

    // Session B reads what session A wrote, in the same org.
    const written = await call(first, { op: 'put', value: { token: vaultSecret } });
    expect(written).toMatchObject({ record: { value: { token: vaultSecret }, revision: 1 } });
    expect(await call(second, { op: 'get' })).toMatchObject({ record: { value: { token: vaultSecret }, revision: 1 } });

    // Revisions and conflicts answer as po-vault's memory vault does.
    const reference = createMemoryVault();
    await reference.put('mcp.secret', 'docs', { token: vaultSecret });
    const steps: Record<string, unknown>[] = [
      { op: 'put', value: 'next', expectRevision: null },
      { op: 'put', value: 'next', expectRevision: 7 },
      { op: 'put', value: 'next', expectRevision: 1 },
      { op: 'delete', expectRevision: 1 },
      { op: 'put', value: 'bad', key: '' },
      { op: 'delete', expectRevision: 2 },
      { op: 'get' },
    ];
    for (const step of steps) {
      const key = (step.key as string | undefined) ?? 'docs';
      const options = step.expectRevision === undefined ? undefined : { expectRevision: step.expectRevision as never };
      let expected: unknown;
      try {
        if (step.op === 'get') expected = { record: (await reference.get('mcp.secret', key)) ?? null };
        else if (step.op === 'put')
          expected = { record: await reference.put('mcp.secret', key, step.value as string, options) };
        else {
          await reference.delete('mcp.secret', key, options);
          expected = { deleted: true };
        }
      } catch (error) {
        expected = { code: (error as { code: string }).code };
      }
      const actual = await call(second, step);
      const shape = (value: unknown) =>
        JSON.parse(
          JSON.stringify(value, (name, item: unknown) =>
            name === 'updatedAt' || name === 'message' ? undefined : item,
          ),
        );
      expect(shape(actual), JSON.stringify(step)).toEqual(shape(expected));
    }
    await call(first, { op: 'put', value: { token: vaultSecret } });

    // Another org's object refuses the session.
    expect(await call(first, { op: 'get', org: b.org })).toMatchObject({ code: 'unreachable' });
    expect(await call(first, { op: 'raw', org: b.org })).toMatchObject({
      error: expect.stringMatching(/Unknown session/u),
    });
    expect(await call(foreign, { op: 'raw' })).toMatchObject({ error: expect.stringMatching(/Unknown session/u) });
    expect(await call(foreign, { op: 'get' }, b)).toEqual({ record: null });

    // The org object stores only ciphertext, and neither the value nor PO_VAULT_KEY reaches a log.
    const network = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    const rows = await network.exec('SELECT * FROM vault_entries');
    expect(rows).toHaveLength(1);
    expect(rows[0]).toMatchObject({ namespace: 'mcp.secret', key: 'docs', revision: 3 });
    expect(JSON.stringify(rows)).not.toContain(vaultSecret);
    expect(JSON.stringify(rows)).not.toContain(vaultKey);
    for (const column of ['wrapped', 'sealed'])
      expect(JSON.parse(rows[0]![column] as string)).toMatchObject({
        iv: expect.any(Array),
        ciphertext: expect.any(Array),
      });
    const logs = captured.join('\n') + JSON.stringify(await (await server.fetch('/test/console')).json());
    expect(logs).not.toContain(vaultSecret);
    expect(logs).not.toContain(vaultKey);
  });
  it('resolves ${vault:NAME} in org MCP headers from the org vault before they reach the server', async () => {
    const vaultSecret = 'org-mcp-header-from-the-vault';
    const created = await cookied(a, `/api/workspaces/${a.workspaceId}/sessions`, { method: 'POST', body: {} });
    const { sessionId } = (await created.json()) as { sessionId: string };
    const path = `/api/orgs/${a.org}/mcp-servers`;
    const reference = { authorization: 'Bearer ${vault:docs-token}' };
    const added = await cookied(a, path, {
      method: 'POST',
      body: { name: 'docs', url: 'https://mcp.example.com/mcp', headers: reference },
    });
    expect(added.status, await added.clone().text()).toBe(201);
    const post = async (route: string, input: Record<string, unknown>) =>
      (
        await server.fetch(route, {
          method: 'POST',
          body: JSON.stringify({ org: a.org, workspaceId: a.workspaceId, sessionId, ...input }),
        })
      ).json() as Promise<Record<string, unknown>>;
    const connect = () => post('/test/mcp-check', { flag: 'on', connect: true });
    const secret = { namespace: 'mcp.secret', key: 'user/docs-token' };
    try {
      // No secret yet: that server fails with the generic message and the reference is never sent.
      expect(await connect()).toEqual({
        failures: [{ name: 'docs', message: 'MCP secret reference could not be resolved.' }],
        tools: [],
        authorization: [],
      });
      // Stored as the Node session stores it: user scope, bound to the server's origin.
      const value = { value: vaultSecret, boundTo: { origin: 'https://mcp.example.com' } };
      expect(await post('/test/vault-check', { ...secret, op: 'put', value })).toMatchObject({
        record: { revision: 1 },
      });
      const connected = await connect();
      expect(connected).toMatchObject({ failures: [], tools: ['docs_echo'] });
      expect(connected.authorization).toContain(`Bearer ${vaultSecret}`);
      expect((connected.authorization as string[]).every((header) => header === `Bearer ${vaultSecret}`)).toBe(true);
      // The org object keeps the reference, never the resolved value.
      expect((await post('/test/mcp-check', { flag: 'on' })).servers).toEqual([
        { name: 'docs', url: 'https://mcp.example.com/mcp', headers: reference },
      ]);
      expect(captured.join('\n')).not.toContain(vaultSecret);
    } finally {
      await post('/test/vault-check', { ...secret, op: 'delete' });
      await cookied(a, `${path}/docs`, { method: 'DELETE' });
    }
  });
  it('gives sessions a browser only when PO_CLOUD_WEB is on, and counts org browser-seconds per day', async () => {
    const created = await cookied(a, `/api/workspaces/${a.workspaceId}/sessions`, { method: 'POST', body: {} });
    const { sessionId } = (await created.json()) as { sessionId: string };
    const check = async (input: Record<string, unknown>) =>
      (
        await server.fetch('/test/browser-check', {
          method: 'POST',
          body: JSON.stringify({ org: a.org, workspaceId: a.workspaceId, sessionId, ...input }),
        })
      ).json();
    // Flag off (the default): no browser service, so po-codemode registers no `page` namespace.
    expect(await check({})).toEqual({ bound: false });
    expect(await check({ flag: 'yes' })).toEqual({ bound: false });
    const network = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    await network.exec('DELETE FROM cloud_browser_usage');
    expect(await check({ flag: 'on' })).toEqual({
      bound: true,
      page: { text: 'Example text' },
      ownZone: { error: "Destination is inside this service's own zone." },
      launches: 1,
    });
    const today = new Date().toISOString().slice(0, 10);
    expect(await network.exec('SELECT day,seconds FROM cloud_browser_usage')).toEqual([{ day: today, seconds: 1 }]);
    // An exhausted day refuses before launching; a stale day is dropped on the next count.
    await network.exec('INSERT INTO cloud_browser_usage VALUES (?,?)', '2000-01-01', 5);
    await network.exec('UPDATE cloud_browser_usage SET seconds=3600 WHERE day=?', today);
    expect(await check({ flag: 'on' })).toMatchObject({
      page: {
        error:
          "This account's daily browser allowance is used up (3600 of 3600 seconds). All its sessions share it, and it resets at 00:00 UTC.",
      },
      launches: 0,
    });
    expect(await network.exec('SELECT day FROM cloud_browser_usage')).toEqual([{ day: today }]);
    // Another org's object or another workspace's session is refused by the quota RPC.
    expect(await check({ flag: 'on', org: b.org })).toMatchObject({
      page: { error: expect.stringMatching(/Unknown session/u) },
    });
    expect(await check({ flag: 'on', workspaceId: b.workspaceId })).toMatchObject({
      page: { error: expect.stringMatching(/Unknown session/u) },
    });
    await network.exec('DELETE FROM cloud_browser_usage');
  });
  it('caps persistent browsers open per org, refreshing a holder and pruning stale rows', async () => {
    const sessions: string[] = [];
    for (let index = 0; index < 3; index += 1) {
      const created = await cookied(a, `/api/workspaces/${a.workspaceId}/sessions`, { method: 'POST', body: {} });
      sessions.push(((await created.json()) as { sessionId: string }).sessionId);
    }
    const slot = async (sessionId: string, open: boolean, org = a.org) =>
      (
        await server.fetch('/test/browser-slot', {
          method: 'POST',
          body: JSON.stringify({ org, workspaceId: a.workspaceId, sessionId, open }),
        })
      ).json();
    const network = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    await network.exec('DELETE FROM cloud_browser_open');
    expect(await slot(sessions[0]!, true)).toEqual({ ok: true, open: 1, limit: 2 });
    expect(await slot(sessions[1]!, true)).toEqual({ ok: true, open: 2, limit: 2 });
    expect(await slot(sessions[2]!, true)).toEqual({ ok: false, open: 2, limit: 2 });
    // A session already holding one is refreshed, not refused.
    expect(await slot(sessions[0]!, true)).toEqual({ ok: true, open: 2, limit: 2 });
    expect(await slot(sessions[1]!, false)).toEqual({ ok: true, open: 1, limit: 2 });
    expect(await slot(sessions[2]!, true)).toEqual({ ok: true, open: 2, limit: 2 });
    // A row Cloudflare's idle timeout must already have closed stops counting.
    await network.exec('UPDATE cloud_browser_open SET refreshed=0 WHERE session=?', sessions[0]!);
    expect(await slot(sessions[1]!, true)).toEqual({ ok: true, open: 2, limit: 2 });
    expect(await slot(sessions[0]!, true, b.org)).toMatchObject({
      error: expect.stringMatching(/Unknown session|Wrong tenant/u),
    });
    await network.exec('DELETE FROM cloud_browser_open');
  });
  it('resumes committed allocation materialization from durable outbox and is idempotent', async () => {
    const identity = await server.getWorker().getDurableObjectStorage('PoIdentityObject', { name: issuer });
    const workspaceId = crypto.randomUUID();
    const payload = JSON.stringify({ orgId: a.org, workspaceId });
    // The persisted shape immediately after an identity commit and before cross-object dispatch.
    await identity.exec('INSERT INTO identity_workspace VALUES (?,?)', workspaceId, a.org);
    await identity.exec(
      'INSERT INTO identity_outbox (id,kind,payload) VALUES (?,?,?)',
      'crash-materialize',
      'materialize-workspace',
      payload,
    );
    expect((await signed(a, '/api/workspaces')).status).toBe(200);
    const network = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    async function recover(jobId: string) {
      expect((await server.fetch('/api/auth/test-arm-outbox', { method: 'POST' })).status).toBe(200);
      await vi.waitFor(
        async () => {
          expect(await identity.exec('SELECT id FROM identity_outbox WHERE id=?', jobId)).toHaveLength(0);
          expect(await network.exec('SELECT id FROM cloud_workspaces WHERE id=?', workspaceId)).toHaveLength(1);
        },
        { timeout: 5000, interval: 100 },
      );
    }
    await recover('crash-materialize');
    // Lost acknowledgement retries the identical materialization, not a second object.
    await identity.exec(
      'INSERT INTO identity_outbox (id,kind,payload) VALUES (?,?,?)',
      'retry-materialize',
      'materialize-workspace',
      payload,
    );
    expect((await signed(a, '/api/workspaces')).status).toBe(200);
    await recover('retry-materialize');
  });
  it('the production identity alarm drains pending workspace materialization without a cloud request', async () => {
    const identity = await server.getWorker().getDurableObjectStorage('PoIdentityObject', { name: issuer });
    const workspaceId = crypto.randomUUID();
    await identity.exec('INSERT INTO identity_workspace VALUES (?,?)', workspaceId, b.org);
    await identity.exec(
      'INSERT INTO identity_outbox (id,kind,payload) VALUES (?,?,?)',
      'alarm-materialize',
      'materialize-workspace',
      JSON.stringify({ orgId: b.org, workspaceId }),
    );
    expect((await server.fetch('/api/auth/test-arm-outbox', { method: 'POST' })).status).toBe(200);
    const network = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: b.org });
    await vi.waitFor(
      async () => {
        expect(await network.exec('SELECT id FROM cloud_workspaces WHERE id=?', workspaceId)).toHaveLength(1);
        expect(await identity.exec('SELECT id FROM identity_outbox WHERE id=?', 'alarm-materialize')).toHaveLength(0);
      },
      { timeout: 5000, interval: 100 },
    );
  });

  it('purges expired replay nonces on deployed admission without deleting live nonces', async () => {
    const sql = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    await sql.exec('INSERT INTO po_federation_replay VALUES (?,?,?)', 'test', 'expired', Date.now() - 1);
    await sql.exec('INSERT INTO po_federation_replay VALUES (?,?,?)', 'test', 'live', Date.now() + 60_000);
    expect((await signed(a, '/api/workspaces')).status).toBe(200);
    expect(await sql.exec('SELECT nonce FROM po_federation_replay WHERE scope=?', 'test')).toEqual([{ nonce: 'live' }]);
  });
  it('refuses unauthenticated and cross-org relay joins before upgrade', async () => {
    expect((await server.fetch(`/api/networks/${a.org}/relay`, { headers: { upgrade: 'websocket' } })).status).toBe(
      403,
    );
    expect(
      (
        await server.fetch(`/api/networks/${b.org}/relay?hostId=host-a`, {
          headers: { upgrade: 'websocket', authorization: `Bearer ${a.token}` },
        })
      ).status,
    ).toBe(403);
  });

  it('applies issuer snapshots before publishing and bootstraps the cloud voter', async () => {
    const response = await signed(a, `/api/networks/${a.org}/roster`);
    expect(response.status, await response.clone().text()).toBe(200);
    const snapshot = (await response.json()) as {
      payload: { epoch: number; hosts: { payload: { hostId: string } }[] };
    };
    expect(snapshot.payload.hosts.some((host) => host.payload.hostId === 'po-cloud')).toBe(true);
    const storage = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    const row = await storage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'roster');
    expect(JSON.parse(row[0]!.value as string).epoch).toBe(snapshot.payload.epoch);
    const lease = await storage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'gateway-lease');
    expect(JSON.parse(lease[0]!.value as string).candidate).toBe('po-cloud');
    const anchor = await storage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'configuration-anchor');
    // Members read the unsigned filtered view; the anchor keeps the issuer-signed snapshot.
    expect(snapshot).not.toHaveProperty('signature');
    expect(snapshot.payload).not.toHaveProperty('genesis');
    expect(JSON.parse(anchor[0]!.value as string).payload).toMatchObject({
      ...snapshot.payload,
      genesis: { hostId: 'po-cloud' },
    });
    const scheduled = (await networkProbe({ org: a.org })) as { alarmAt: number };
    expect(scheduled.alarmAt - Date.now()).toBeGreaterThan(5_000);
    expect(scheduled.alarmAt - Date.now()).toBeLessThanOrEqual(15_000);
    for (const [hostId, keys] of relayHosts) {
      const now = Date.now();
      const entry = signEnvelope(
        a.privateKey,
        'po/roster/v1',
        {
          hostId,
          networkId: a.org,
          owner: { issuer, subject: a.subject },
          publicKey: keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
          deviceKeyId: `phone-${a.subject}`,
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
    expect((await signed(a, `/api/networks/${a.org}/roster`)).status).toBe(200);
    // A member view replayed as C6 state is refused.
    expect((await signed(a, `/api/networks/${a.org}/network/roster.apply`, 'POST', snapshot)).status).toBe(403);
    const forged = { ...snapshot, signature: 'forged' };
    expect((await signed(a, `/api/networks/${a.org}/network/roster.apply`, 'POST', forged)).status).toBe(403);
  });

  const hostRequest = (operation: string, input?: unknown, hostId = 'host-a') => {
    const direct = operation === 'capabilities';
    const path = `/api/networks/${a.org}/network/${operation}`;
    const body = direct ? '' : JSON.stringify(input);
    const now = Date.now();
    const proof = signEnvelope(
      relayHosts.get(hostId)!.privateKey,
      'po/host-request/v1',
      {
        networkId: a.org,
        hostId,
        destination: 'po-cloud',
        method: direct ? 'GET' : 'POST',
        path,
        bodyHash: digest(body),
        nonce: crypto.randomUUID(),
        issuedAt: now,
        expiresAt: now + 60_000,
      },
      nodeWebSecurityCrypto,
    );
    return server.fetch(path, {
      method: direct ? 'GET' : 'POST',
      headers: { 'x-po-host-proof': JSON.stringify(proof) },
      ...(direct ? {} : { body }),
    });
  };
  it('fences signed account leases to one enrolled host and refuses unknown and legacy operations', async () => {
    const base = {
      version: VAULT_ACCOUNT_VERSION,
      namespace: 'mcp.oauth',
      key: 'host-lease-check',
      holderId: 'holder',
    };
    const acquire = { ...base, action: 'acquire' };
    relayHosts.set('unlisted-host', generateKeyPairSync('ec', { namedCurve: 'prime256v1' }));
    expect((await hostRequest('vault.lease', acquire, 'unlisted-host')).status).toBe(403);
    relayHosts.delete('unlisted-host');
    expect((await hostRequest('vault.unknown', base)).status).toBe(403);
    expect(await (await hostRequest('vault.delete', { ...base, version: 1 })).json()).toEqual({
      ok: false,
      code: 'unsupported',
    });
    const result = (await (await hostRequest('vault.lease', acquire)).json()) as { lease: { fence: string } };
    expect(result).toMatchObject({ ok: true, version: VAULT_ACCOUNT_VERSION, lease: { holderId: base.holderId } });
    const bound = { ...base, fence: result.lease.fence };
    expect(await (await hostRequest('vault.lease', { ...bound, action: 'renew' }, 'host-b')).json()).toEqual({
      ok: false,
      code: 'denied',
    });
    expect(await (await hostRequest('vault.lease', { ...bound, action: 'release' })).json()).toMatchObject({
      ok: true,
      lease: null,
    });
  });

  it('isolates vault.member.* partitions per person, enforces po/grant/v1 checks in order, and keeps org vault.* unchanged', async () => {
    await addSessionViewer();
    const identity = await server.getWorker().getDurableObjectStorage('PoIdentityObject', { name: issuer });
    const networkStorage = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    const base = { version: VAULT_ACCOUNT_VERSION, namespace: 'secrets', key: 'TOKEN' };

    // 1. Direct host-owner member vault ops vs org vault ops.
    expect(await (await hostRequest('vault.put', { ...base, key: 'ORG_KEY', value: 'org-val' })).json()).toMatchObject({
      ok: true,
      version: VAULT_ACCOUNT_VERSION,
      record: { value: 'org-val', revision: 1 },
    });
    expect(await (await hostRequest('vault.member.put', { ...base, value: 'alice-personal' })).json()).toMatchObject({
      ok: true,
      version: VAULT_ACCOUNT_VERSION,
      record: { value: 'alice-personal', revision: 1 },
    });
    expect(await (await hostRequest('vault.get', base)).json()).toMatchObject({ ok: true, missing: true });
    expect(await (await hostRequest('vault.get', { ...base, key: 'ORG_KEY' })).json()).toMatchObject({
      ok: true,
      record: { value: 'org-val' },
    });
    expect(await (await hostRequest('vault.member.get', base)).json()).toMatchObject({
      ok: true,
      record: { value: 'alice-personal' },
    });
    expect(await (await hostRequest('vault.member.list', { version: VAULT_ACCOUNT_VERSION })).json()).toMatchObject({
      ok: true,
      entries: expect.arrayContaining([expect.objectContaining({ namespace: 'secrets', key: 'TOKEN' })]),
    });

    // 2. Valid grant lets host-a act on member B's partition; member A cannot read member B.
    // Earlier tests can revoke B's grants person-wide; sign against B's current epoch.
    const epochRows = (await identity.exec('SELECT epoch FROM identity_epoch WHERE subject = ?', b.subject)) as {
      epoch: number;
    }[];
    const baseEpoch = epochRows[0]?.epoch;
    const makeGrant = (overrides: Record<string, unknown> = {}, signer = b.privateKey) => {
      const now = Date.now();
      return signEnvelope(
        signer,
        'po/grant/v1',
        {
          issuer,
          subject: b.subject,
          deviceKeyId: `phone-${b.subject}`,
          revocationEpoch: baseEpoch ?? 0,
          grantId: crypto.randomUUID(),
          networkId: a.org,
          workspaceId: a.workspaceId,
          callingHostId: 'host-a',
          targetHostId: 'po-cloud',
          operations: [
            'vault.member.list',
            'vault.member.get',
            'vault.member.put',
            'vault.member.delete',
            'vault.member.lease',
          ],
          constraints: {},
          notBefore: now - 1_000,
          issuedAt: now - 1_000,
          expiresAt: now + 600_000,
          redelegable: false,
          ...overrides,
        },
        nodeWebSecurityCrypto,
      );
    };

    const validGrant = makeGrant();
    // Even if actingPrincipal names A, member derives ONLY from the signed grant issuer+subject (B).
    expect(
      await (
        await hostRequest('vault.member.put', {
          ...base,
          key: 'BOB_ONLY',
          value: 'bob-personal',
          workspaceId: a.workspaceId,
          actingPrincipal: { issuer, subject: a.subject },
          grant: validGrant,
        })
      ).json(),
    ).toMatchObject({ ok: true, record: { value: 'bob-personal', revision: 1 } });

    // Member A (direct, no grant) cannot read Member B's entry.
    expect(await (await hostRequest('vault.member.get', { ...base, key: 'BOB_ONLY' })).json()).toMatchObject({
      ok: true,
      missing: true,
    });
    // With B's grant, host-a reads B's entry.
    expect(
      await (await hostRequest('vault.member.get', { ...base, key: 'BOB_ONLY', grant: validGrant })).json(),
    ).toMatchObject({ ok: true, record: { value: 'bob-personal' } });

    // 3. Copying B's ciphertext row into A's partition in SQL fails to decrypt.
    const memberRows = (await networkStorage.exec(
      'SELECT member, namespace, key, revision, updated_at, wrapped, sealed FROM member_vault_entries',
    )) as {
      member: string;
      namespace: string;
      key: string;
      revision: number;
      updated_at: number;
      wrapped: string;
      sealed: string;
    }[];
    const aliceRow = memberRows.find((r) => r.key === 'TOKEN')!;
    const bobRow = memberRows.find((r) => r.key === 'BOB_ONLY')!;
    expect(aliceRow.member).not.toBe(bobRow.member);
    await networkStorage.exec(
      'INSERT INTO member_vault_entries (member, namespace, key, revision, updated_at, wrapped, sealed) VALUES (?, ?, ?, ?, ?, ?, ?)',
      aliceRow.member,
      bobRow.namespace,
      'COPIED_FROM_BOB',
      bobRow.revision,
      bobRow.updated_at,
      bobRow.wrapped,
      bobRow.sealed,
    );
    expect(await (await hostRequest('vault.member.get', { ...base, key: 'COPIED_FROM_BOB' })).json()).toEqual({
      ok: false,
      code: 'corrupt',
    });

    // 4. Denial matrix: each must fail closed with a clear error code.
    // (a) No grant (actingPrincipal without grant, and null grant)
    expect(
      await (
        await hostRequest('vault.member.get', {
          ...base,
          key: 'BOB_ONLY',
          actingPrincipal: { issuer, subject: b.subject },
        })
      ).json(),
    ).toEqual({ ok: false, code: 'denied' });
    expect(await (await hostRequest('vault.member.get', { ...base, key: 'BOB_ONLY', grant: null })).json()).toEqual({
      ok: false,
      code: 'denied',
    });

    // (b) Expired grant
    const now = Date.now();
    const expiredGrant = makeGrant({ issuedAt: now - 120_000, notBefore: now - 120_000, expiresAt: now - 60_000 });
    expect(
      await (await hostRequest('vault.member.get', { ...base, key: 'BOB_ONLY', grant: expiredGrant })).json(),
    ).toEqual({ ok: false, code: 'expired' });

    // (c) Wrong workspace (unallocated workspace & mismatched request workspaceId)
    const wrongWsGrant = makeGrant({ workspaceId: b.workspaceId });
    expect(
      await (await hostRequest('vault.member.get', { ...base, key: 'BOB_ONLY', grant: wrongWsGrant })).json(),
    ).toEqual({ ok: false, code: 'denied' });
    expect(
      await (
        await hostRequest('vault.member.get', {
          ...base,
          key: 'BOB_ONLY',
          workspaceId: 'wrong-workspace',
          grant: validGrant,
        })
      ).json(),
    ).toEqual({ ok: false, code: 'denied' });

    // (d) Wrong host (callingHostId != proven host-a, and wrong targetHostId)
    const wrongHostGrant = makeGrant({ callingHostId: 'host-b' });
    expect(
      await (await hostRequest('vault.member.get', { ...base, key: 'BOB_ONLY', grant: wrongHostGrant })).json(),
    ).toEqual({ ok: false, code: 'denied' });
    const wrongTargetGrant = makeGrant({ targetHostId: 'other-cloud' });
    expect(
      await (await hostRequest('vault.member.get', { ...base, key: 'BOB_ONLY', grant: wrongTargetGrant })).json(),
    ).toEqual({ ok: false, code: 'denied' });

    // (e) Missing operation
    const missingOpGrant = makeGrant({ operations: ['vault.member.list'] });
    expect(
      await (await hostRequest('vault.member.get', { ...base, key: 'BOB_ONLY', grant: missingOpGrant })).json(),
    ).toEqual({ ok: false, code: 'denied' });

    // (f) Revoked grant: signed under an epoch that no longer matches the person's current one.
    const staleGrant = makeGrant({ revocationEpoch: (baseEpoch ?? 0) + 1 });
    expect(
      await (await hostRequest('vault.member.get', { ...base, key: 'BOB_ONLY', grant: staleGrant })).json(),
    ).toEqual({ ok: false, code: 'revoked' });

    // (g) Person left org
    const freshGrant = makeGrant();
    expect(
      await (await hostRequest('vault.member.get', { ...base, key: 'BOB_ONLY', grant: freshGrant })).json(),
    ).toMatchObject({ ok: true, record: { value: 'bob-personal' } });
    await identity.exec('DELETE FROM member WHERE organizationId = ? AND userId = ?', a.org, b.subject);
    expect(
      await (await hostRequest('vault.member.get', { ...base, key: 'BOB_ONLY', grant: freshGrant })).json(),
    ).toEqual({ ok: false, code: 'denied' });

    // Clean up test entries
    await hostRequest('vault.member.delete', base);
    await hostRequest('vault.delete', { ...base, key: 'ORG_KEY' });
    await networkStorage.exec('DELETE FROM member_vault_entries WHERE key IN (?, ?)', 'BOB_ONLY', 'COPIED_FROM_BOB');
  });

  it('negotiates Cloud and peer capabilities, owner grants and durable workspace templates', async () => {
    const own = await hostRequest('capabilities');
    expect(own.status).toBe(200);
    const cloud = (await own.json()) as FederationEnvelope<'po/capabilities/v1'>;
    relayHosts.set('unlisted-host', generateKeyPairSync('ec', { namedCurve: 'prime256v1' }));
    expect((await hostRequest('capabilities', undefined, 'unlisted-host')).status).toBe(403);
    expect((await hostRequest('directory.read', { networkId: a.org }, 'unlisted-host')).status).toBe(403);
    expect(cloud).toMatchObject({
      tag: 'po/capabilities/v1',
      payload: { hostId: 'po-cloud', networkId: a.org, templates: [] },
    });
    expect(cloud.payload.packages).toHaveLength(COMPOSED_PACKAGES.length);
    expect(cloud.payload.packages.every((pkg) => /^[a-f0-9]{64}$/.test(pkg.contractFingerprint))).toBe(true);
    const now = Date.now();
    const manifest = signEnvelope(
      relayHosts.get('host-a')!.privateKey,
      'po/capabilities/v1',
      {
        hostId: 'host-a',
        networkId: a.org,
        packages: [
          {
            name: '@agimon-ai/po-calendar',
            version: '1',
            contractFingerprint: 'a'.repeat(64),
            operations: [{ scope: 'workspace' as const, names: ['list', 'create'] }],
          },
          // The cloud composes its own Calendar, which hides host-a's; this one only host-a provides.
          {
            name: '@test/host-a-only',
            version: '1',
            contractFingerprint: 'b'.repeat(64),
            operations: [{ scope: 'workspace' as const, names: ['list'] }],
          },
        ],
        templates: [],
        issuedAt: now,
        expiresAt: now + 86_400_000,
      },
      nodeWebSecurityCrypto,
    );
    expect(await (await hostRequest('directory.publish', manifest)).json()).toBe(true);
    expect(await (await hostRequest('directory.publish', manifest)).json()).toBe(false);
    expect(
      (await hostRequest('directory.publish', { ...manifest, payload: { ...manifest.payload, hostId: 'host-b' } }))
        .status,
    ).toBe(403);
    expect(await (await hostRequest('directory.read', { networkId: a.org })).json()).toEqual(
      expect.arrayContaining([manifest]),
    );
    const gatewayStorage = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    const gatewayRow = (
      await gatewayStorage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'gateway-lease')
    )[0]!;
    await gatewayStorage.exec('DELETE FROM cloud_network_state WHERE name=?', 'gateway-lease');
    expect((await hostRequest('directory.read', { networkId: a.org })).status).toBe(403);
    expect((await hostRequest('directory.publish', manifest)).status).toBe(403);
    expect((await hostRequest('capabilities')).status).toBe(200);
    await gatewayStorage.exec(
      'INSERT OR REPLACE INTO cloud_network_state VALUES (?,?)',
      'gateway-lease',
      gatewayRow.value,
    );
    const compositions = await signed(a, '/api/compositions');
    expect(compositions.status, await compositions.clone().text()).toBe(200);
    const projection = (await compositions.json()) as { workspaces: { id: string; providers: unknown[] }[] };
    // The issuer can authenticate this host but cannot pin it as the Cloud worker's own device.
    const selected = projection.workspaces.find((workspace) => workspace.id === a.workspaceId)!;
    expect(selected.providers).not.toContainEqual(
      expect.objectContaining({ hostId: 'host-a', packageName: '@test/host-a-only' }),
    );
    expect(projection).toMatchObject({
      network: { hostId: 'po-cloud', networkId: a.org },
      workspaces: expect.arrayContaining([
        expect.objectContaining({
          id: a.workspaceId,
          providers: expect.arrayContaining([
            expect.objectContaining({
              hostId: 'po-cloud',
              packageName: '@agimon-ai/po-calendar',
              provenance: 'local',
              status: 'available',
            }),
          ]),
        }),
      ]),
    });
    const target = `/api/network/workspaces/${a.workspaceId}`;
    const makeGrants = () =>
      [['list'], ['create']].map((operations) =>
        signEnvelope(
          a.privateKey,
          'po/grant/v1',
          {
            ...grantEpochs(a),
            issuer,
            subject: a.subject,
            grantId: crypto.randomUUID(),
            deviceKeyId: `phone-${a.subject}`,
            networkId: a.org,
            workspaceId: a.workspaceId,
            callingHostId: 'po-cloud',
            targetHostId: 'host-a',
            operations,
            constraints: { package: '@agimon-ai/po-calendar' },
            notBefore: now,
            issuedAt: now,
            expiresAt: now + 86_400_000,
            redelegable: false as const,
          },
          nodeWebSecurityCrypto,
        ),
      );
    const input = { providerHostId: 'host-a', packageName: '@agimon-ai/po-calendar' };
    const ownerStorage = await server.getWorker().getDurableObjectStorage('PoIdentityObject', { name: issuer });
    await ownerStorage.exec('UPDATE member SET role=? WHERE userId=? AND organizationId=?', 'member', a.subject, a.org);
    await renewIdentityToken(a);
    expect((await signed(a, `${target}/consents`, 'POST', { ...input, grants: makeGrants() })).status).toBe(403);
    expect((await signed(a, `${target}/config`, 'PUT', { native: { template: 'not-owner' } })).status).toBe(403);
    await ownerStorage.exec('UPDATE member SET role=? WHERE userId=? AND organizationId=?', 'owner', a.subject, a.org);
    await renewIdentityToken(a);
    const grants = makeGrants();
    expect((await signed(a, `${target}/consents`, 'POST', { ...input, grants: [grants[0]] })).status).toBe(400);
    const invalidScopes = [
      { deviceKeyId: 'another-device' },
      { issuer: 'https://wrong.test' },
      { subject: b.subject },
      { targetHostId: 'host-b' },
      { workspaceId: b.workspaceId },
      { networkId: b.org },
      { callingHostId: 'another-home' },
      { notBefore: now + 31_000 },
      { expiresAt: now - 1 },
      { expiresAt: Date.now() + 29_000 },
      { issuedAt: now - 31 * 86_400_000 },
      { constraints: { package: 'another-package' } },
    ];
    for (const override of invalidScopes) {
      const bad = grants.map((grant) =>
        signEnvelope(a.privateKey, 'po/grant/v1', { ...grant.payload, ...override }, nodeWebSecurityCrypto),
      );
      expect(
        (await signed(a, `${target}/consents`, 'POST', { ...input, grants: bad })).status,
        JSON.stringify(override),
      ).toBe(400);
    }
    const wrongKey = grants.map((grant) =>
      signEnvelope(b.privateKey, 'po/grant/v1', grant.payload, nodeWebSecurityCrypto),
    );
    expect((await signed(a, `${target}/consents`, 'POST', { ...input, grants: wrongKey })).status).toBe(400);
    const consent = await signed(a, `${target}/consents`, 'POST', { ...input, grants });
    expect(consent.status, await consent.clone().text()).toBe(201);
    const listed = await signed(a, `${target}/consents`);
    expect(await listed.json()).toMatchObject({
      consents: [expect.objectContaining({ providerHostId: 'host-a', grants })],
      candidates: expect.any(Array),
    });
    expect((await signed(b, `${target}/consents`)).status).toBe(403);
    expect(
      (
        await signed(a, `${target}/config`, 'PUT', {
          web: { template: 'configured-web' },
          native: { template: 'configured-native' },
        })
      ).status,
    ).toBe(200);
    expect((await signed(a, `${target}/config`, 'PUT', { native: { template: 5 } })).status).toBe(400);
    await server.getWorker().evictDurableObject('PoWorkspaceObject', { name: `${a.org}/${a.workspaceId}` });
    const configured = await signed(a, `/api/compositions?workspaceId=${a.workspaceId}`);
    expect(await configured.json()).toMatchObject({
      template: { id: 'configured-web', mount: { scope: 'workspace', workspaceId: a.workspaceId } },
      nativeTemplate: { id: 'configured-native' },
    });
    expect((await signed(a, `/api/compositions?workspaceId=${b.workspaceId}`)).status).toBe(403);
    const revoke = `${target}/consents/host-a/${encodeURIComponent('@agimon-ai/po-calendar')}`;
    expect((await signed(a, revoke, 'DELETE', {})).status).toBe(403);
    const revoked = await signed(a, revoke, 'DELETE');
    expect(revoked.status, await revoked.clone().text()).toBe(200);
    expect(await (await signed(a, `${target}/consents`)).json()).toMatchObject({ consents: [] });
    // Simulate an aged, previously verified manifest with real crypto. Directory reads must drop it,
    // and revocation must hide even last-known package metadata from the workspace.
    const expired = signEnvelope(
      relayHosts.get('host-a')!.privateKey,
      'po/capabilities/v1',
      {
        ...manifest.payload,
        issuedAt: now - 86_400_000,
        expiresAt: now - 1,
      },
      nodeWebSecurityCrypto,
    );
    const storage = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    await storage.exec(
      'UPDATE po_network_capabilities SET envelope_json=? WHERE network=? AND host=?',
      JSON.stringify(expired),
      a.org,
      'host-a',
    );
    await storage.exec(
      'INSERT OR REPLACE INTO cloud_network_state VALUES (?,?)',
      'capability:host-a',
      JSON.stringify(expired),
    );
    const afterRevocation = (await (await signed(a, '/api/compositions')).json()) as typeof projection;
    expect(
      afterRevocation.workspaces.find((workspace) => workspace.id === a.workspaceId)!.providers,
    ).not.toContainEqual(expect.objectContaining({ hostId: 'host-a' }));
    expect(await (await hostRequest('directory.read', { networkId: a.org })).json()).not.toEqual(
      expect.arrayContaining([expired]),
    );
    // Host membership alone is not consent to read account settings.
    expect((await hostRequest(GLOBAL_SETTINGS_READ_OPERATION, {})).status).toBe(403);
    // The earlier retirement and rejoin must not carry private settings into this membership.
    const settingsUrl = new URL(`${issuer}/api/account/settings?org=${a.org}`);
    const headers = { cookie: a.cookie, origin: 'po://', 'x-po-csrf': '1' };
    const current = await server.fetch(settingsUrl.href, { headers });
    expect(current.status).toBe(200);
    const settings = (await current.json()) as { yaml: string; hash: string; memberId: string };
    expect(settings.yaml).toBe('');
    settingsUrl.searchParams.set('expectedHash', settings.hash);
    settingsUrl.searchParams.set('expectedMemberId', settings.memberId);
    const saved = await server.fetch(settingsUrl.href, { method: 'PUT', headers, body: 'voice:\n  language: en\n' });
    expect(saved.status).toBe(200);
    const delegatedRequest = async (who: Person, sessionId?: string) => {
      const workspaceId = sessionId ? a.workspaceId : 'account';
      const callingHostId = sessionId ? 'foreign-provider' : 'host-a';
      const signingKey = relayHosts.get(callingHostId)!.privateKey;
      const method = sessionId ? 'GET' : 'POST';
      const issuedAt = Date.now();
      const grant = signEnvelope(
        who.privateKey,
        'po/grant/v1',
        {
          ...grantEpochs(who),
          issuer,
          subject: who.subject,
          deviceKeyId: `phone-${who.subject}`,
          grantId: crypto.randomUUID(),
          networkId: a.org,
          workspaceId,
          callingHostId,
          targetHostId: 'po-cloud',
          operations: [sessionId ? 'chat.join' : GLOBAL_SETTINGS_READ_OPERATION],
          constraints: {},
          redelegable: false as const,
          notBefore: issuedAt,
          issuedAt,
          expiresAt: issuedAt + 3_600_000,
        },
        nodeWebSecurityCrypto,
      );
      const proof: IdentityProof = {
        deviceId: `phone-${who.subject}`,
        org: a.org,
        grant,
        issuedAt,
        expiresAt: issuedAt + 60_000,
        nonce: crypto.randomUUID(),
        signature: '',
      };
      proof.signature = sign(
        'sha256',
        attestationBytes('po/identity-mint/v1', identityProofFields(issuer, who.subject, 'delegate', proof)),
        { key: signingKey, dsaEncoding: 'ieee-p1363' },
      ).toString('base64url');
      const minted = await server.fetch('/api/auth/delegated-token', {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(proof),
      });
      if (who !== a && !minted.ok) return minted;
      expect(minted.status, await minted.clone().text()).toBe(200);
      const { token } = (await minted.json()) as { token: string };
      const path = sessionId
        ? '/api/workspaces/' + workspaceId + '/sessions/' + sessionId + '/chat/join'
        : '/api/networks/' + a.org + '/network/' + GLOBAL_SETTINGS_READ_OPERATION;
      const envelope = signEnvelope(
        signingKey,
        'po/host-request/v1',
        {
          issuer,
          subject: who.subject,
          deviceKeyId: proof.deviceId,
          tokenHash: digest(token),
          delegatedTokenHash: digest(token),
          callingHostId,
          grantId: grant.payload.grantId,
          actingPrincipal: { issuer, subject: who.subject },
          destinationHostId: 'po-cloud',
          networkId: a.org,
          workspaceId,
          ...(sessionId ? { sessionId } : {}),
          method,
          canonicalTarget: path,
          bodyDigest: digest(sessionId ? '' : '{}'),
          issuedAt,
          expiresAt: issuedAt + 60_000,
          nonce: crypto.randomUUID(),
        },
        nodeWebSecurityCrypto,
      );
      return server.fetch(path, {
        method,
        ...(sessionId ? {} : { body: '{}' }),
        headers: {
          'x-po-identity-token': token,
          'x-po-federation-envelope': JSON.stringify(envelope),
          'x-po-federation-grant': JSON.stringify(grant),
        },
      });
    };
    const settingsRequest = (who = a) => delegatedRequest(who);
    expect(await (await settingsRequest()).json()).toMatchObject({
      ok: true,
      yaml: 'voice:\n  language: en\n',
    });
    // Add another person's nonvoting host through the real issuer roster API.
    const identity = await server.getWorker().getDurableObjectStorage('PoIdentityObject', { name: issuer });
    await identity.exec(
      'INSERT INTO member (id,organizationId,userId,role,createdAt) VALUES (?,?,?,?,?)',
      crypto.randomUUID(),
      a.org,
      b.subject,
      'member',
      Date.now(),
    );
    const foreignKeys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    relayHosts.set('foreign-provider', foreignKeys);
    const foreignEntry = signEnvelope(
      b.privateKey,
      'po/roster/v1',
      {
        hostId: 'foreign-provider',
        networkId: a.org,
        owner: { issuer, subject: b.subject },
        publicKey: foreignKeys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
        deviceKeyId: `phone-${b.subject}`,
        endpoints: [],
        voter: false,
        issuedAt: Date.now(),
        expiresAt: Date.now() + 86_400_000,
      },
      nodeWebSecurityCrypto,
    );
    const added = await server.fetch(`/api/networks/${a.org}/hosts`, {
      method: 'POST',
      headers: { cookie: b.cookie, origin: 'po://', 'content-type': 'application/json' },
      body: JSON.stringify({ entry: foreignEntry }),
    });
    expect(added.status, await added.clone().text()).toBe(200);
    // A second member changes nothing for the owner: their host still reads their settings, and names them.
    expect(await (await settingsRequest()).json()).toMatchObject({
      ok: true,
      yaml: 'voice:\n  language: en\n',
      binding: { issuer, subject: a.subject, org: a.org },
    });
    // The other member cannot grant a host they do not own, so it never reads their settings.
    const member = { ...b, org: a.org };
    await renewIdentityToken(member);
    expect((await settingsRequest(member)).status).toBe(403);
    // The delegated token proves who is joining, not permission to read this conversation.
    const sessionsPath = '/api/workspaces/' + a.workspaceId + '/sessions';
    const created = await signed(a, sessionsPath, 'POST', {});
    expect(created.status).toBe(201);
    const { sessionId } = (await created.json()) as { sessionId: string };
    const share = (view: string[]) =>
      signed(a, sessionsPath + '/' + sessionId + '/access', 'PUT', { visibility: 'private', view, interact: [] });
    expect((await delegatedRequest(member, sessionId)).status).toBe(404);
    expect((await share([member.subject])).status).toBe(200);
    const participant = await delegatedRequest(member, sessionId);
    expect(participant.status, await participant.clone().text()).toBe(200);
    expect(await participant.json()).toMatchObject({ sessionId, level: 'view' });
    expect((await share([])).status).toBe(200);
    expect((await delegatedRequest(member, sessionId)).status).toBe(404);
    const foreignManifest = signEnvelope(
      foreignKeys.privateKey,
      'po/capabilities/v1',
      {
        ...manifest.payload,
        hostId: 'foreign-provider',
        packages: [{ ...manifest.payload.packages[0]!, name: '@test/foreign-calendar' }],
        ...validFor(86_400_000),
      },
      nodeWebSecurityCrypto,
    );
    expect(await (await hostRequest('directory.publish', foreignManifest, 'foreign-provider')).json()).toBe(true);
    const rows = async () =>
      (await (await signed(a, '/api/compositions')).json()) as {
        workspaces: {
          id: string;
          providers: { hostId: string; provenance: string; status: string; reason?: string }[];
        }[];
      };
    const providers = (result: Awaited<ReturnType<typeof rows>>) =>
      result.workspaces.find((workspace) => workspace.id === a.workspaceId)!.providers;
    expect(providers(await rows()).some((provider) => provider.hostId === 'foreign-provider')).toBe(false);
    expect(await (await signed(a, `${target}/consents`)).json()).toMatchObject({
      candidates: expect.arrayContaining([
        expect.objectContaining({
          hostId: 'foreign-provider',
          packageName: '@test/foreign-calendar',
          operations: ['create', 'list'],
        }),
      ]),
    });
    const foreignGrants = grants.map((grant) =>
      signEnvelope(
        a.privateKey,
        'po/grant/v1',
        {
          ...grant.payload,
          targetHostId: 'foreign-provider',
          constraints: { package: '@test/foreign-calendar' },
        },
        nodeWebSecurityCrypto,
      ),
    );
    expect(
      (
        await signed(a, `${target}/consents`, 'POST', {
          providerHostId: 'foreign-provider',
          packageName: '@test/foreign-calendar',
          grants: foreignGrants,
        })
      ).status,
    ).toBe(201);
    expect(providers(await rows())).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ hostId: 'foreign-provider', provenance: 'consented', status: 'available' }),
      ]),
    );
    const workspaceStorage = await server
      .getWorker()
      .getDurableObjectStorage('PoWorkspaceObject', { name: `${a.org}/${a.workspaceId}` });
    await workspaceStorage.exec(
      "UPDATE workspace_state SET value=json_set(value,'$.expiresAt',?) WHERE name LIKE 'consent:%'",
      Date.now() - 1,
    );
    expect(providers(await rows())).toEqual(
      expect.arrayContaining([
        expect.objectContaining({ hostId: 'foreign-provider', status: 'unavailable', reason: 'consent-expired' }),
      ]),
    );
  });

  it('an org A token and org A host key cannot admit a socket in org B', async () => {
    expect((await signed(b, `/api/networks/${b.org}/roster`)).status).toBe(200);
    const key = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const now = Date.now();
    const entry = signEnvelope(
      b.privateKey,
      'po/roster/v1',
      {
        hostId: 'host-a',
        networkId: b.org,
        owner: { issuer, subject: b.subject },
        publicKey: key.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
        deviceKeyId: `phone-${b.subject}`,
        endpoints: [],
        voter: false,
        issuedAt: now,
        expiresAt: now + 86_400_000,
      },
      nodeWebSecurityCrypto,
    );
    expect(
      (
        await server.fetch(`/api/networks/${b.org}/hosts`, {
          method: 'POST',
          headers: { cookie: b.cookie, origin: 'po://', 'content-type': 'application/json' },
          body: JSON.stringify({ entry }),
        })
      ).status,
    ).toBe(200);
    expect((await signed(b, `/api/networks/${b.org}/roster`)).status).toBe(200);
    const response = await server.fetch(`/api/networks/${b.org}/relay?hostId=host-a`, {
      headers: { upgrade: 'websocket', authorization: `Bearer ${a.token}` },
    });
    expect(response.status).toBe(101); // Transport upgrade is not host admission.
    const socket = response.webSocket!;
    const challenge = nextRelayMessage(socket);
    socket.accept();
    const value = (await challenge) as { challenge: string };
    const proof = signEnvelope(
      relayHosts.get('host-a')!.privateKey,
      'po/host-request/v1',
      {
        ...hostProof('host-a', value.challenge).payload,
        networkId: b.org,
        path: `/api/networks/${b.org}/relay`,
      },
      nodeWebSecurityCrypto,
    );
    const closed = relayClosed(socket);
    socket.send(JSON.stringify(proof));
    expect(await closed).toBe(1008);
  });

  it('requires a fresh per-socket host challenge and rejects a squatter and a second-socket replay', async () => {
    const first = await openRelay('host-a');
    const proof = hostProof('host-a', first.challenge);
    const admitted = nextRelayMessage(first.socket);
    first.socket.send(JSON.stringify(proof));
    expect(await admitted).toMatchObject({ admitted: true, hostId: 'host-a' });
    const squatter = await openRelay('host-a');
    const closed = relayClosed(squatter.socket);
    squatter.socket.send(JSON.stringify(proof));
    expect(await closed).toBe(1008);
    const other = await openRelay('host-b');
    const bad = relayClosed(other.socket);
    other.socket.send(JSON.stringify(hostProof('host-a', other.challenge)));
    expect(await bad).toBe(1008);
    first.socket.close();
  });

  it('refuses clear fields smuggled inside a sealed envelope after wake', async () => {
    const sender = await admitRelay('host-a');
    await server.getWorker().evictDurableObject('PoNetworkObject', { name: a.org });
    const closed = relayClosed(sender);
    sender.send(
      JSON.stringify({
        destinationHostId: 'host-a',
        sealed: { v: 1, n: 'a'.repeat(16), c: 'b'.repeat(22), token: 'secret' },
      }),
    );
    expect(await closed).toBe(1008);
  });

  it('routes only public link proofs for the admitted source across hibernation', async () => {
    const sender = await admitRelay('host-a');
    const destination = await admitRelay('host-b');
    await server.getWorker().evictDurableObject('PoNetworkObject', { name: a.org });
    const issuedAt = Date.now();
    const proof = signEnvelope(
      relayHosts.get('host-a')!.privateKey,
      'po/host-request/v1',
      {
        networkId: a.org,
        epoch: 1,
        hostId: 'host-a',
        destinationHostId: 'host-b',
        publicKey: createClientHandshake(nodeWebSecurityCrypto).publicKey,
        echo: '',
        challenge: crypto.randomUUID(),
        issuedAt,
        expiresAt: issuedAt + 60_000,
      },
      nodeWebSecurityCrypto,
    );
    const offer = { v: 1, kind: 'link', proof };
    const received = nextRelayMessage(destination);
    sender.send(JSON.stringify(offer));
    expect(await received).toEqual(offer);
    const closed = relayClosed(destination);
    destination.send(JSON.stringify(offer));
    expect(await closed).toBe(1008);
    sender.close();
  });

  it('forwards unchanged sealed frames only to the named admitted host and destination rejects replay', async () => {
    const sender = await admitRelay('host-a');
    const squatter = await openRelay('host-b');
    const squatterFrames: unknown[] = [];
    squatter.socket.addEventListener('message', (event) => squatterFrames.push(event.data));
    const senderFrames: unknown[] = [];
    sender.addEventListener('message', (event) => senderFrames.push(event.data));
    const client = createClientHandshake(nodeWebSecurityCrypto);
    const host = createHostHandshake(nodeWebSecurityCrypto);
    const seal = client.accept(host.publicKey)!;
    const open = host.accept(client.publicKey)!;
    const now = Date.now();
    const request = signEnvelope(
      relayHosts.get('host-a')!.privateKey,
      'po/host-request/v1',
      {
        issuedAt: now,
        expiresAt: now + 60_000,
        nonce: crypto.randomUUID(),
      },
      nodeWebSecurityCrypto,
    );
    const plaintext = new TextEncoder().encode(JSON.stringify(request));
    const sealed = seal.seal(plaintext);
    expect(sealed.ok).toBe(true);
    if (!sealed.ok) throw new Error('Seal failed');
    const frame = { destinationHostId: 'host-b', sealed: sealed.envelope };
    // With only an unadmitted destination, the frame must be dropped.
    sender.send(JSON.stringify(frame));
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(squatterFrames).toEqual([]);
    const destination = await admitRelay('host-b');
    const incoming = nextRelayMessage(destination);
    sender.send(JSON.stringify(frame));
    const forwarded = (await incoming) as NetworkRelayFrame;
    expect(forwarded).toEqual(frame);
    expect(JSON.stringify(forwarded)).not.toContain('nonce');
    const verify = async (bytes: Uint8Array) =>
      verifyEnvelope(
        relayHosts.get('host-a')!.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
        'po/host-request/v1',
        JSON.parse(new TextDecoder().decode(bytes)),
        Date.now(),
        nodeWebSecurityCrypto,
      );
    expect(await receiveNetworkFrame(forwarded, 'host-b', open, verify)).toEqual(plaintext);
    expect(await receiveNetworkFrame(forwarded, 'host-b', open, verify)).toBeUndefined();
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect(senderFrames).toEqual([]);
    expect(squatterFrames).toEqual([]);
    await server.getWorker().evictDurableObject('PoNetworkObject', { name: a.org });
    const afterWake = nextRelayMessage(destination);
    const fresh = seal.seal(plaintext);
    if (!fresh.ok) throw new Error('Seal failed');
    sender.send(JSON.stringify({ destinationHostId: 'host-b', sealed: fresh.envelope }));
    expect(await afterWake).toEqual({ destinationHostId: 'host-b', sealed: fresh.envelope });
    const replaced = relayClosed(destination);
    const reconnect = await admitRelay('host-b');
    expect(await replaced).toBe(1000);
    sender.close();
    reconnect.close();
    squatter.socket.close();
  });

  it('coalesces relay roster reads within the bound and refreshes after injected cache expiry', async () => {
    const sender = await admitRelay('host-a');
    const destination = await admitRelay('host-b');
    const reads = async () => Number(await (await server.fetch('/api/auth/test-roster-reads')).json());
    const before = await reads();
    const frame = { destinationHostId: 'host-b', sealed: { v: 1, n: 'a'.repeat(16), c: 'b'.repeat(22) } };
    for (let index = 0; index < 2; index++) {
      const received = nextRelayMessage(destination);
      sender.send(JSON.stringify(frame));
      expect(await received).toEqual(frame);
    }
    expect(await reads()).toBe(before);
    await networkProbe({ org: a.org, rosterTime: Date.now() + 30_001 });
    const received = nextRelayMessage(destination);
    sender.send(JSON.stringify(frame));
    expect(await received).toEqual(frame);
    expect(await reads()).toBe(before + 1);
    await networkProbe({ org: a.org, rosterTime: 0 });
    sender.close();
    destination.close();
  });

  it('refuses expired unadmitted challenges even with a valid signed envelope', async () => {
    const socket = await openRelay('host-a');
    const proof = hostProof('host-a', socket.challenge);
    expect(
      verifyEnvelope(
        relayHosts.get('host-a')!.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
        'po/host-request/v1',
        proof,
        Date.now(),
        nodeWebSecurityCrypto,
      ),
    ).toBe(true);
    // The fixture advances only this socket challenge deadline by 31 seconds, not the envelope clock.
    await networkProbe({ org: a.org, expireChallenge: true });
    const closed = relayClosed(socket.socket);
    socket.socket.send(JSON.stringify(proof));
    expect(await closed).toBe(1008);
  });

  it('drops tombstoned hosts and their already admitted sockets at the next issuer epoch', async () => {
    const live = await admitRelay('host-b');
    const snapshot = (await (await signed(a, `/api/networks/${a.org}/roster`)).json()) as {
      payload: { epoch: number };
    };
    const now = Date.now();
    const change = signEnvelope(
      a.privateKey,
      'po/roster/v1',
      {
        networkId: a.org,
        hostId: 'host-b',
        epoch: snapshot.payload.epoch + 1,
        signerKeyId: `phone-${a.subject}`,
        change: { kind: 'evict' as const },
        issuedAt: now,
        expiresAt: now + 86_400_000,
      },
      nodeWebSecurityCrypto,
    );
    const response = await server.fetch(`/api/networks/${a.org}/changes`, {
      method: 'POST',
      headers: { cookie: a.cookie, origin: 'po://', 'content-type': 'application/json' },
      body: JSON.stringify({ change }),
    });
    expect(response.status, await response.clone().text()).toBe(200);
    const closed = relayClosed(live);
    expect((await signed(a, `/api/networks/${a.org}/roster`)).status).toBe(200);
    expect(await closed).toBe(1008);
    expect(
      (await server.fetch(`/api/networks/${a.org}/relay?hostId=host-b`, { headers: { upgrade: 'websocket' } })).status,
    ).toBe(403);
  });

  it('refuses bad body hashes, nonvoter ballots and workspace host-proof authority', async () => {
    const path = `/api/networks/${a.org}/network/coordinator.vote`;
    const body = JSON.stringify({
      network: a.org,
      epoch: 1,
      term: 10,
      candidate: 'po-cloud',
      priority: 0,
      issuedAt: Date.now(),
      expiresAt: Date.now() + 20_000,
    });
    const now = Date.now();
    const proof = signEnvelope(
      relayHosts.get('host-a')!.privateKey,
      'po/host-request/v1',
      {
        networkId: a.org,
        hostId: 'host-a',
        destination: 'po-cloud',
        method: 'POST',
        path,
        bodyHash: digest(body),
        nonce: crypto.randomUUID(),
        issuedAt: now,
        expiresAt: now + 60_000,
      },
      nodeWebSecurityCrypto,
    );
    expect(
      (await server.fetch(path, { method: 'POST', body, headers: { 'x-po-host-proof': JSON.stringify(proof) } }))
        .status,
    ).toBe(403);
    expect(
      (
        await server.fetch(`/api/workspaces/${a.workspaceId}/sessions`, {
          method: 'POST',
          body: '{}',
          headers: { 'x-po-host-proof': JSON.stringify(proof) },
        })
      ).status,
    ).toBe(403);
    const cloudStorage = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    const keys = JSON.parse(
      (await cloudStorage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'host-key'))[0]!.value as string,
    ) as { privateKey: string };
    const cloudProof = signEnvelope(
      createPrivateKey(keys.privateKey),
      'po/host-request/v1',
      {
        ...proof.payload,
        hostId: 'po-cloud',
      },
      nodeWebSecurityCrypto,
    );
    expect(
      (
        await server.fetch(path, {
          method: 'POST',
          body: body + ' ',
          headers: { 'x-po-host-proof': JSON.stringify(cloudProof) },
        })
      ).status,
    ).toBe(403);
    const record = await cloudStorage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'gateway-lease');
    const lease = JSON.parse(record[0]!.value as string) as Lease;
    const leaseBody = JSON.stringify(lease);
    const leasePath = `/api/networks/${a.org}/network/coordinator.lease`;
    const install = signEnvelope(
      createPrivateKey(keys.privateKey),
      'po/host-request/v1',
      {
        ...proof.payload,
        hostId: 'po-cloud',
        path: leasePath,
        bodyHash: digest(leaseBody),
        nonce: crypto.randomUUID(),
      },
      nodeWebSecurityCrypto,
    );
    const submit = () =>
      server.fetch(leasePath, {
        method: 'POST',
        body: leaseBody,
        headers: { 'x-po-host-proof': JSON.stringify(install) },
      });
    const installed = await submit();
    expect(installed.status).toBe(200);
    expect(await installed.json()).toBe(true);
    expect((await submit()).status).toBe(403);
    install.payload.nonce = crypto.randomUUID();
    const again = signEnvelope(
      createPrivateKey(keys.privateKey),
      'po/host-request/v1',
      install.payload,
      nodeWebSecurityCrypto,
    );
    expect(
      await (
        await server.fetch(leasePath, {
          method: 'POST',
          body: leaseBody,
          headers: { 'x-po-host-proof': JSON.stringify(again) },
        })
      ).json(),
    ).toBe(true);
  });

  it('commits fence and effect atomically, rolls back failure, then refuses a stale term after DO restart', async () => {
    const storage = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    const records = await storage.exec('SELECT name,value FROM cloud_network_state');
    const key = createPrivateKey(
      JSON.parse(records.find((row) => row.name === 'host-key')!.value as string).privateKey,
    );
    const original = JSON.parse(records.find((row) => row.name === 'gateway-lease')!.value as string) as Lease;
    const lease = (term: number): Lease => {
      const p = {
        network: a.org,
        epoch: original.epoch,
        term,
        candidate: 'po-cloud',
        priority: 0,
        issuedAt: Date.now(),
        expiresAt: Date.now() + 25_000,
      };
      const vote = { ...p, voter: 'po-cloud' };
      return {
        ...p,
        votes: [
          {
            ...vote,
            signature: sign('sha256', attestationBytes('po/vote/v1', voteFields(vote).map(String)), {
              key,
              dsaEncoding: 'ieee-p1363',
            }).toString('base64url'),
          },
        ],
      };
    };
    const term2 = lease(original.term + 1);
    const term3 = lease(original.term + 2);
    expect(await networkProbe({ org: a.org, lease: term2 })).toMatchObject({ accepted: true, effect: term2.term });
    expect(await networkProbe({ org: a.org, lease: term3, fail: true })).toMatchObject({
      rolledBack: true,
      effect: term2.term,
      election: { fence: { term: term2.term } },
    });
    const before = (await networkProbe({ org: a.org, lease: term3 })) as { instance: string };
    expect(before).toMatchObject({ accepted: true, effect: term3.term });
    const path = `/api/networks/${a.org}/network/coordinator.mutate`;
    const applied = await signed(a, path, 'POST', {
      lease: term3,
      operation: 'directory.put',
      input: { hostId: 'host-a', manifest: 'current' },
    });
    expect(applied.status).toBe(200);
    expect(await applied.json()).toBe(true);
    const stale = await signed(a, path, 'POST', {
      lease: term2,
      operation: 'directory.put',
      input: { hostId: 'host-a', manifest: 'stale' },
    });
    expect(await stale.json()).toBe(false);
    const directory = await storage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'directory:host-a');
    expect(JSON.parse(directory[0]!.value as string).manifest).toBe('current');
    await server.getWorker().evictDurableObject('PoNetworkObject', { name: a.org });
    const after = (await networkProbe({ org: a.org, lease: term2 })) as { instance: string };
    expect(after).toMatchObject({ accepted: false, effect: term3.term, election: { fence: { term: term3.term } } });
    expect(after.instance).not.toBe(before.instance);
    expect(
      (await server.fetch(`/api/networks/${a.org}/relay?hostId=host-a`, { headers: { upgrade: 'websocket' } })).status,
    ).toBe(403);
    const expiredProposal = {
      ...term3,
      term: term3.term + 1,
      issuedAt: Date.now() - 40_000,
      expiresAt: Date.now() - 15_000,
    };
    const expiredVote = { ...expiredProposal, voter: 'po-cloud' };
    const expired = {
      ...expiredProposal,
      votes: [
        {
          ...expiredVote,
          signature: sign('sha256', attestationBytes('po/vote/v1', voteFields(expiredVote).map(String)), {
            key,
            dsaEncoding: 'ieee-p1363',
          }).toString('base64url'),
        },
      ],
    };
    await storage.exec('UPDATE cloud_network_state SET value=? WHERE name=?', JSON.stringify(expired), 'gateway-lease');
    expect(
      (await server.fetch(`/api/networks/${a.org}/relay?hostId=host-a`, { headers: { upgrade: 'websocket' } })).status,
    ).toBe(403);
    await networkProbe({ org: a.org, clearLease: true });
    expect(
      (await server.fetch(`/api/networks/${a.org}/relay?hostId=host-a`, { headers: { upgrade: 'websocket' } })).status,
    ).toBe(403);
  });

  it('loads pre-E eviction rows through the Cloud codec without losing accepted values', async () => {
    const storage = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: b.org });
    const rows = await storage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'election');
    const original = rows[0]!.value as string;
    const state = JSON.parse(original);
    state.pendingChange = {
      eviction: { network: b.org, epoch: state.roster.epoch + 1, removed: 'legacy', signature: 'old-owner-signature' },
      ballot: { term: 1, proposer: 'po-cloud' },
      activateAt: Date.now() + 60_000,
    };
    await storage.exec('UPDATE cloud_network_state SET value=? WHERE name=?', JSON.stringify(state), 'election');
    expect(await networkProbe({ org: b.org })).toMatchObject({
      election: { pendingChange: { change: { kind: 'evict', removed: 'legacy' } } },
    });
    await storage.exec('UPDATE cloud_network_state SET value=? WHERE name=?', original, 'election');
  });

  it('refuses late C6 seeding even when its flags name an uncommitted voter', async () => {
    const storage = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: b.org });
    const rows = await storage.exec('SELECT name,value FROM cloud_network_state');
    const election = rows.find((row) => row.name === 'election')!.value as string;
    const roster = JSON.parse(rows.find((row) => row.name === 'roster')!.value as string);
    expect(roster.epoch).toBeGreaterThan(1);
    await storage.exec('DELETE FROM cloud_network_state WHERE name IN (?,?)', 'election', 'gateway-lease');
    await storage.exec(
      'UPDATE cloud_network_state SET value=? WHERE name=?',
      JSON.stringify({ ...roster, epoch: 0 }),
      'roster',
    );
    expect((await signed(b, `/api/networks/${b.org}/roster`)).status).toBe(200);
    expect(await storage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'election')).toEqual([]);
    const now = Date.now();
    expect(
      (
        await signed(b, `/api/networks/${b.org}/network/coordinator.vote`, 'POST', {
          network: b.org,
          epoch: roster.epoch,
          term: 99,
          candidate: 'po-cloud',
          priority: 0,
          issuedAt: now,
          expiresAt: now + 25_000,
        })
      ).status,
    ).toBe(403);
    const snapshot = (await (await signed(b, `/api/networks/${b.org}/roster`)).json()) as {
      payload: { epoch: number };
    };
    const removal = signEnvelope(
      b.privateKey,
      'po/roster/v1',
      {
        networkId: b.org,
        hostId: 'host-a',
        epoch: snapshot.payload.epoch + 1,
        signerKeyId: `phone-${b.subject}`,
        change: { kind: 'evict' as const },
        issuedAt: now,
        expiresAt: now + 86_400_000,
      },
      nodeWebSecurityCrypto,
    );
    expect(
      (
        await server.fetch(`/api/networks/${b.org}/changes`, {
          method: 'POST',
          headers: { cookie: b.cookie, origin: 'po://', 'content-type': 'application/json' },
          body: JSON.stringify({ change: removal }),
        })
      ).status,
    ).toBe(200);
    expect((await signed(b, `/api/networks/${b.org}/roster`)).status).toBe(200);
    const sole = JSON.parse(
      (await storage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'snapshot'))[0]!.value as string,
    );
    expect(sole.payload.hosts).toHaveLength(1);
    expect(sole.payload.changes.length).toBeGreaterThan(0);
    expect(await storage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'election')).toEqual([]);
    await storage.exec('INSERT INTO cloud_network_state VALUES (?,?)', 'election', election);
  });

  it('admits only issuer-verified genesis anchors, preserving the original expired envelope', async () => {
    const org = 'genesis-anchor-fixture';
    const keys = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const issuerPublicKey = keys.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url');
    const original = { hostId: 'old-voter', publicKey: issuerPublicKey, enrollmentGeneration: 1 };
    const payload = {
      genesis: { ...original, epoch: 7 },
      networkId: org,
      epoch: 7,
      members: [{ principal: { issuer, subject: a.subject }, role: 'owner' as const }],
      hosts: [{ payload: { ...original, voter: true } }],
      changes: [],
      issuedAt: Date.now() - 100_000,
      expiresAt: Date.now() - 1000,
    };
    const genesis = signEnvelope(keys.privateKey, 'po/roster/v1', payload, nodeWebSecurityCrypto);
    const wrongKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    await networkProbe({ org });
    const storage = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: org });
    await storage.exec('INSERT OR REPLACE INTO cloud_network_state VALUES (?,?)', 'snapshot', JSON.stringify(genesis));
    await storage.exec(
      'INSERT OR REPLACE INTO cloud_network_state VALUES (?,?)',
      'roster',
      JSON.stringify({ networkId: org, hosts: [original] }),
    );
    expect(await networkProbe({ org, genesis: { payload: null }, issuerPublicKey })).toMatchObject({
      adopted: false,
      election: null,
    });
    expect(
      await networkProbe({
        org,
        genesis: signEnvelope(wrongKey.privateKey, 'po/roster/v1', payload, nodeWebSecurityCrypto),
        issuerPublicKey,
      }),
    ).toMatchObject({ adopted: false, election: null });
    expect(
      await networkProbe({
        org,
        genesis: signEnvelope(
          keys.privateKey,
          'po/roster/v1',
          {
            ...payload,
            genesis: { ...payload.genesis, hostId: 'desired-only' },
          },
          nodeWebSecurityCrypto,
        ),
        issuerPublicKey,
      }),
    ).toMatchObject({ adopted: false, election: null });
    expect(
      await networkProbe({
        org,
        genesis: signEnvelope(
          keys.privateKey,
          'po/roster/v1',
          {
            ...payload,
            genesis: { ...payload.genesis, epoch: 8 },
          },
          nodeWebSecurityCrypto,
        ),
        issuerPublicKey,
      }),
    ).toMatchObject({ adopted: false, election: null });
    expect(
      await networkProbe({
        org,
        genesis: signEnvelope(
          keys.privateKey,
          'po/roster/v1',
          { ...payload, networkId: 'other-network' },
          nodeWebSecurityCrypto,
        ),
        issuerPublicKey,
      }),
    ).toMatchObject({ adopted: false, election: null });
    expect(await networkProbe({ org, genesis, issuerPublicKey })).toMatchObject({
      adopted: true,
      anchor: genesis,
      election: { roster: { epoch: 7, voters: ['old-voter'] } },
    });
    expect(await networkProbe({ org, genesis, issuerPublicKey })).toMatchObject({
      adopted: false,
      anchor: genesis,
      election: { roster: { epoch: 7, voters: ['old-voter'] } },
    });
  });

  it('requires pinned owner authorization and commits additions with only the old Cloud voter', async () => {
    const storage = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    const rows = await storage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'election');
    const state = JSON.parse(rows[0]!.value as string);
    expect(state.roster.voters).toEqual(['po-cloud']);
    const snapshot = (await (await signed(a, `/api/networks/${a.org}/roster`)).json()) as {
      payload: { epoch: number };
    };
    const cached = JSON.parse(
      (await storage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'snapshot'))[0]!.value as string,
    );
    const oldEntry = cached.payload.hosts.find(
      (entry: { payload: { hostId: string } }) => entry.payload.hostId === 'host-a',
    );
    const updatedEntry = signEnvelope(
      a.privateKey,
      'po/roster/v1',
      {
        ...oldEntry.payload,
        voter: true,
        issuedAt: Date.now(),
        expiresAt: Date.now() + 86_400_000,
      },
      nodeWebSecurityCrypto,
    );
    expect(
      (
        await server.fetch(`/api/networks/${a.org}/hosts`, {
          method: 'POST',
          headers: { cookie: a.cookie, origin: 'po://', 'content-type': 'application/json' },
          body: JSON.stringify({ entry: updatedEntry }),
        })
      ).status,
    ).toBe(200);
    const desired = signEnvelope(
      a.privateKey,
      'po/roster/v1',
      {
        networkId: a.org,
        hostId: 'host-a',
        epoch: snapshot.payload.epoch + 2,
        signerKeyId: `phone-${a.subject}`,
        change: { kind: 'voter' as const, voter: true },
        issuedAt: Date.now(),
        expiresAt: Date.now() + 86_400_000,
      },
      nodeWebSecurityCrypto,
    );
    expect(
      (
        await server.fetch(`/api/networks/${a.org}/changes`, {
          method: 'POST',
          headers: { cookie: a.cookie, origin: 'po://', 'content-type': 'application/json' },
          body: JSON.stringify({ change: desired }),
        })
      ).status,
    ).toBe(200);
    expect((await signed(a, `/api/networks/${a.org}/roster`)).status).toBe(200);
    const peer = async (operation: string, input: unknown) => {
      const path = `/api/networks/${a.org}/network/${operation}`;
      const body = JSON.stringify(input);
      const proof = signEnvelope(
        relayHosts.get('host-a')!.privateKey,
        'po/host-request/v1',
        {
          networkId: a.org,
          hostId: 'host-a',
          destination: 'po-cloud',
          method: 'POST',
          path,
          bodyHash: digest(body),
          nonce: crypto.randomUUID(),
          ...validFor(60_000),
        },
        nodeWebSecurityCrypto,
      );
      return server.fetch(path, { method: 'POST', body, headers: { 'x-po-host-proof': JSON.stringify(proof) } });
    };
    expect(
      (
        await peer('configuration.promise', {
          network: a.org,
          epoch: state.roster.epoch + 1,
          ballot: { term: 1, proposer: 'host-a' },
        })
      ).status,
    ).toBe(403);
    expect((await peer('configuration.accept', {})).status).toBe(403);
    const history = await peer('configuration.history', { network: a.org, afterEpoch: state.roster.epoch });
    expect(history.status).toBe(200);
    expect(await history.json()).toEqual([]);
    const servedAnchor = await peer('configuration.genesis', { network: a.org });
    expect(servedAnchor.status).toBe(200);
    expect(await servedAnchor.json()).toEqual(
      JSON.parse(
        (await storage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'configuration-anchor'))[0]!
          .value as string,
      ),
    );
    const publicKey = relayHosts.get('host-a')!.publicKey.export({ format: 'jwk' });
    const change = {
      network: a.org,
      epoch: state.roster.epoch + 1,
      kind: 'add' as const,
      added: 'host-a',
      addedKey: JSON.stringify(publicKey),
    };
    const authorization = (value: typeof change, key = a.privateKey) =>
      sign('sha256', attestationBytes('po/roster/v1', voterChangeFields({ ...value, signature: '' }).map(String)), {
        key,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url');
    expect(
      (await signed(a, '/api/network/voters', 'POST', { change, authorization: authorization(change, b.privateKey) }))
        .status,
    ).toBe(403);
    const unknown = { ...change, added: 'untrusted-target' };
    const denied = await signed(a, '/api/network/voters', 'POST', {
      change: unknown,
      authorization: authorization(unknown),
    });
    expect(denied.status).toBe(200);
    expect(await denied.json()).toBeNull();
    const response = await signed(a, '/api/network/voters', 'POST', { change, authorization: authorization(change) });
    expect(response.status, await response.clone().text()).toBe(200);
    const certificate = (await response.json()) as ChangeCertificate;
    expect(certificate).not.toBeNull();
    expect(certificate.votes.map((vote) => vote.voter)).toEqual(['po-cloud']);
    expect((await networkProbe({ org: a.org })) as object).toMatchObject({
      election: { roster: { epoch: state.roster.epoch, voters: ['po-cloud'] } },
    });
    expect(await networkProbe({ org: a.org, electionTime: certificate.activateAt + 2_000 })).toMatchObject({
      election: {
        roster: { epoch: change.epoch, voters: ['po-cloud', 'host-a'] },
        committedChanges: [expect.objectContaining({ change: expect.objectContaining({ added: 'host-a' }) })],
      },
    });
    expect(await storage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'gateway-lease')).toEqual([]);
    const activated = (await networkProbe({ org: a.org })) as {
      election: { term: number; grant: { expiresAt: number } };
    };
    const now = activated.election.grant.expiresAt + 2_000;
    await networkProbe({ org: a.org, electionTime: now, tick: false });
    const proposal = {
      network: a.org,
      epoch: change.epoch,
      term: activated.election.term + 1,
      candidate: 'host-a',
      priority: 0,
      issuedAt: now,
      expiresAt: now + 30_000,
    };
    const voteResponse = await peer('coordinator.vote', proposal);
    expect(voteResponse.status).toBe(200);
    const cloudVote = await voteResponse.json();
    expect(cloudVote).toMatchObject({ voter: 'po-cloud', candidate: 'host-a', epoch: change.epoch });
    const ownVote = { ...proposal, voter: 'host-a' };
    const lease = {
      ...proposal,
      votes: [
        cloudVote,
        {
          ...ownVote,
          signature: sign('sha256', attestationBytes('po/vote/v1', voteFields(ownVote).map(String)), {
            key: relayHosts.get('host-a')!.privateKey,
            dsaEncoding: 'ieee-p1363',
          }).toString('base64url'),
        },
      ],
    };
    expect(await (await peer('coordinator.lease', lease)).json()).toBe(true);
    const staleProposal = { ...proposal, epoch: state.roster.epoch, candidate: 'po-cloud', term: proposal.term + 1 };
    const oldVote = { ...staleProposal, voter: 'po-cloud' };
    const cloudKey = createPrivateKey(
      JSON.parse(
        (await storage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'host-key'))[0]!.value as string,
      ).privateKey,
    );
    const stale = {
      ...staleProposal,
      votes: [
        {
          ...oldVote,
          signature: sign('sha256', attestationBytes('po/vote/v1', voteFields(oldVote).map(String)), {
            key: cloudKey,
            dsaEncoding: 'ieee-p1363',
          }).toString('base64url'),
        },
      ],
    };
    expect(await networkProbe({ org: a.org, lease: stale })).toMatchObject({ accepted: false });
  });

  it('joins through the production alarm, catches up before voting, and campaigns in the added configuration', async () => {
    const person = await signup('node-first@example.com', '192.0.2.84');
    const oldKey = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
    const entry = signEnvelope(
      person.privateKey,
      'po/roster/v1',
      {
        hostId: 'host-a',
        networkId: person.org,
        owner: { issuer, subject: person.subject },
        publicKey: oldKey.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url'),
        deviceKeyId: 'phone-' + person.subject,
        endpoints: [],
        voter: true,
        issuedAt: Date.now(),
        expiresAt: Date.now() + 86_400_000,
      },
      nodeWebSecurityCrypto,
    );
    const registered = await server.fetch('/api/networks/' + person.org + '/hosts', {
      method: 'POST',
      headers: { cookie: person.cookie, origin: 'po://', 'content-type': 'application/json' },
      body: JSON.stringify({ entry }),
    });
    expect(registered.status, await registered.clone().text()).toBe(200);
    const roster = await signed(person, '/api/networks/' + person.org + '/roster');
    expect(roster.status, await roster.clone().text()).toBe(200);
    const storage = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: person.org });
    const identity = await server.getWorker().getDurableObjectStorage('PoIdentityObject', { name: issuer });
    const encrypted = (await identity.exec('SELECT ciphertext FROM identity_roster_key WHERE id=1'))[0]!
      .ciphertext as string;
    const issuerKey = createPrivateKey(
      await symmetricDecrypt({ key: 'cloud-test-identity-wrap-secret-0123456789', data: encrypted }),
    );
    const anchor = JSON.parse(
      (await storage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'snapshot'))[0]!.value as string,
    );
    expect(anchor.payload.genesis.hostId).toBe('host-a');
    const epoch = anchor.payload.genesis.epoch;
    const cloudKey = createPrivateKey(
      JSON.parse(
        (await storage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'host-key'))[0]!.value as string,
      ).privateKey,
    );
    const cloudPublicKey = createPublicKey(cloudKey).export({ format: 'jwk' }) as JsonWebKey;
    let clock = Date.now();
    let state = initialState({ network: person.org, epoch, owner: person.subject, voters: ['host-a'] });
    let peer!: ConfigurationService;
    peer = createConfigurationService({
      network: person.org,
      hostId: 'host-a',
      timing: { maxLeaseMs: 30_000, maxClockSkewMs: 2_000 },
      now: () => clock,
      storage: {
        transact: async (_network, update) => {
          const next = update(structuredClone(state));
          state = next.state;
          return next.result;
        },
      },
      trustedKey: (hostId) =>
        hostId === 'host-a'
          ? (oldKey.publicKey.export({ format: 'jwk' }) as JsonWebKey)
          : hostId === 'po-cloud'
            ? cloudPublicKey
            : null,
      sign: async (tag, fields) =>
        sign('sha256', attestationBytes(tag, fields), { key: oldKey.privateKey, dsaEncoding: 'ieee-p1363' }).toString(
          'base64url',
        ),
      verify: async (key, _tag, bytes, signature) =>
        crypto.subtle.verify(
          { name: 'ECDSA', hash: 'SHA-256' },
          await crypto.subtle.importKey('jwk', key, { name: 'ECDSA', namedCurve: 'P-256' }, false, ['verify']),
          new Uint8Array(Buffer.from(signature, 'base64url')),
          new Uint8Array(bytes),
        ),
      verifyOwner: async (change, signature) =>
        verifyDeviceSignature(
          createPublicKey(person.privateKey).export({ format: 'der', type: 'spki' }).toString('base64url'),
          'po/roster/v1',
          voterChangeFields(change).map(String),
          signature,
          nodeWebSecurityCrypto,
        ),
      send: async (hostId, op, input) => {
        if (hostId !== 'host-a') return undefined;
        if (op === 'configuration.promise')
          return peer.promise(input as Parameters<ConfigurationService['promise']>[0]);
        if (op === 'configuration.accept') return peer.accept(input as Parameters<ConfigurationService['accept']>[0]);
        if (op === 'configuration.activate') return peer.activate(input as ChangeCertificate);
        return undefined;
      },
    });
    const change = {
      network: person.org,
      epoch: epoch + 1,
      kind: 'add' as const,
      added: 'po-cloud',
      addedKey: JSON.stringify(cloudPublicKey),
      signature: '',
    };
    change.signature = sign('sha256', attestationBytes('po/roster/v1', voterChangeFields(change).map(String)), {
      key: person.privateKey,
      dsaEncoding: 'ieee-p1363',
    }).toString('base64url');
    const certificate = await peer.propose(change);
    expect(certificate).not.toBeNull();
    clock = certificate!.activateAt + 2_000;
    await peer.tick();
    expect(state.roster.voters).toEqual(['host-a', 'po-cloud']);
    // Clear the service's volatile cache just as a newly activated joiner would have none.
    await server.getWorker().evictDurableObject('PoNetworkObject', { name: person.org });
    const fixture = {
      anchor,
      history: state.committedChanges,
      privateKey: oldKey.privateKey.export({ format: 'pem', type: 'pkcs8' }).toString(),
      historyAvailable: false,
    };
    expect(await networkProbe({ org: person.org, peerFixture: fixture, electionTime: clock })).toMatchObject({
      anchor,
      votingReady: false,
      election: { roster: { epoch, voters: ['host-a'] } },
    });
    expect(await storage.exec('SELECT value FROM cloud_network_state WHERE name=?', 'gateway-lease')).toEqual([]);
    const issuerAuthorized = {
      ...certificate!.change,
      signature: sign('sha256', attestationBytes('po/roster/v1', voterChangeFields(certificate!.change).map(String)), {
        key: issuerKey,
        dsaEncoding: 'ieee-p1363',
      }).toString('base64url'),
    };
    const issuerCertificate = {
      ...certificate!,
      change: issuerAuthorized,
      votes: certificate!.votes.map((vote) => ({ ...vote, change: issuerAuthorized })),
    };
    expect(
      await networkProbe({
        org: person.org,
        peerFixture: { ...fixture, historyAvailable: true, history: [issuerCertificate] },
        electionTime: clock,
      }),
    ).toMatchObject({ votingReady: false, election: { roster: { epoch, voters: ['host-a'] } } });
    expect(
      await networkProbe({ org: person.org, peerFixture: { ...fixture, historyAvailable: true }, electionTime: clock }),
    ).toMatchObject({
      anchor,
      votingReady: true,
      election: { roster: { epoch: epoch + 1, voters: ['host-a', 'po-cloud'] } },
      lease: { candidate: 'po-cloud', epoch: epoch + 1 },
    });
  });

  it('serves only owner-authorized Cloud C8 events and refuses unnamed or relocated writes', async () => {
    const target = `/api/network/workspaces/${a.workspaceId}/calendar`;
    const query = { input: { query: { from: Date.now(), to: Date.now() + 86_400_000 } } };
    const listed = await signed(a, `${target}/list`, 'POST', query);
    expect(listed.status, await listed.clone().text()).toBe(200);
    expect(await listed.json()).toEqual([
      { hostId: 'po-cloud', fetchedAt: expect.any(Number), status: 'ok', items: [] },
    ]);
    expect((await signed(b, `${target}/list`, 'POST', query)).status).toBe(403);
    const event = {
      title: 'Reminder',
      prompt: 'Check',
      schedule: { kind: 'interval', seconds: 30 },
      target: { kind: 'existingSession', sessionId: 'session', hostId: 'remote' },
    };
    expect((await signed(a, `${target}/create`, 'POST', { input: { event } })).status).toBe(400);
    expect(
      (await signed(a, `${target}/create`, 'POST', { input: { event }, destinationHostId: 'remote' })).status,
    ).toBe(400);
    // Cloud has no local executor, and a remote event without device consent is refused.
    expect(
      (await signed(a, `${target}/create`, 'POST', { input: { event }, destinationHostId: 'po-cloud' })).status,
    ).toBe(400);
    expect(
      (
        await signed(a, `${target}/create`, 'POST', {
          input: { event: { ...event, target: { ...event.target, hostId: 'po-cloud' } } },
          destinationHostId: 'po-cloud',
        })
      ).status,
    ).toBe(400);
  });

  it('retains failed durable purge work and reports overdue jobs using injected now', async () => {
    const person = await signup('purge-retry@example.com', '192.0.2.18');
    const identity = await server.getWorker().getDurableObjectStorage('PoIdentityObject', { name: issuer });
    const network = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: person.org });
    // A durable trigger simulates a storage outage before even the tombstone can commit.
    await network.exec(
      "CREATE TRIGGER fail_purge BEFORE INSERT ON cloud_tombstone BEGIN SELECT RAISE(ABORT, 'injected purge failure'); END",
    );
    const deleted = await server.fetch('/api/auth/organization/delete', {
      method: 'POST',
      headers: { cookie: person.cookie, origin: 'po://', 'content-type': 'application/json' },
      body: JSON.stringify({ organizationId: person.org }),
    });
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    const receipt = (await deleted.json()) as { deletedAt: number; purgeDueAt: number };
    expect(receipt.purgeDueAt - receipt.deletedAt).toBe(30 * 24 * 60 * 60_000);
    expect(
      await identity.exec("SELECT attempts FROM identity_outbox WHERE kind='purge' AND payload=?", person.org),
    ).toEqual([{ attempts: 1 }]);
    // Advance just this job's retry eligibility, keeping the original SLA intact.
    const makeDue = async (attempts: number) => {
      expect(
        await identity.exec(
          "SELECT attempts FROM identity_outbox WHERE kind='purge' AND payload=? AND next_attempt_at>created_at AND last_error='delivery-failed'",
          person.org,
        ),
      ).toEqual([{ attempts }]);
      await identity.exec("UPDATE identity_outbox SET next_attempt_at=0 WHERE kind='purge' AND payload=?", person.org);
    };
    await makeDue(1);
    await server.fetch(`/api/auth/test-drain-outbox?now=${receipt.purgeDueAt + 1}`, { method: 'POST' });
    await makeDue(2);
    const retry = await server.fetch(`/api/auth/test-drain-outbox?now=${receipt.purgeDueAt + 1}`, { method: 'POST' });
    expect(await retry.json()).toMatchObject({
      overdue: [{ payload: person.org, attempts: 3, due_at: receipt.purgeDueAt }],
    });
    expect((await signed(person, '/api/workspaces')).status).toBe(403);
    await network.exec('DROP TRIGGER fail_purge');
    await makeDue(3);
    await server.fetch(`/api/auth/test-drain-outbox?now=${receipt.purgeDueAt + 1}`, { method: 'POST' });
    expect(await identity.exec("SELECT id FROM identity_outbox WHERE kind='purge' AND payload=?", person.org)).toEqual(
      [],
    );
    expect(await network.exec('SELECT * FROM cloud_tombstone')).toEqual([{ id: 1, state: 'tombstoned-complete' }]);
    expect(await network.exec('SELECT * FROM cloud_workspaces')).toEqual([]);
  });

  it('purge fences tokens first, removes encrypted keys and tenant session SQL, and retries as a no-op', async () => {
    const created = await signed(a, `/api/workspaces/${a.workspaceId}/sessions`, 'POST', {});
    const { sessionId } = (await created.json()) as { sessionId: string };
    const session = await server
      .getWorker()
      .getDurableObjectStorage('PoSessionObject', { name: `${a.org}/${a.workspaceId}/${sessionId}` });
    expect((await signed(a, `/api/orgs/${a.org}/provider-key`, 'POST', { apiKey: secretKey })).status).toBe(200);
    await session.exec('CREATE TABLE purge_probe (secret TEXT)');
    await session.exec('INSERT INTO purge_probe VALUES (?)', 'session-private-data');
    const deleted = await server.fetch('/api/auth/delete-account', {
      method: 'POST',
      headers: { cookie: a.cookie, origin: 'po://', 'content-type': 'application/json' },
      body: '{}',
    });
    expect(deleted.status, await deleted.clone().text()).toBe(200);
    expect((await signed(a, '/api/workspaces')).status).toBe(410);
    expect((await signed(a, `/api/workspaces/${a.workspaceId}/sessions`, 'POST', {})).status).toBe(410);
    expect((await signed(a, `/api/orgs/${a.org}/provider-key`, 'POST', { apiKey: secretKey })).status).toBe(410);
    const network = await server.getWorker().getDurableObjectStorage('PoNetworkObject', { name: a.org });
    expect(await network.exec('SELECT * FROM provider_credentials')).toEqual([]);
    expect(await network.exec('SELECT * FROM provider_models')).toEqual([]);
    expect(await network.exec('SELECT * FROM provider_custom')).toEqual([]);
    expect(await network.exec('SELECT * FROM po_network_capabilities')).toEqual([]);
    expect(await network.exec('SELECT * FROM cloud_sessions')).toEqual([]);
    expect(await network.exec('SELECT * FROM cloud_workspaces')).toEqual([]);
    await vi.waitFor(
      async () => {
        expect(await network.exec('SELECT * FROM cloud_tombstone')).toEqual([{ id: 1, state: 'tombstoned-complete' }]);
      },
      { timeout: 10000, interval: 100 },
    );
    const workspaceState = await server
      .getWorker()
      .getDurableObjectStorage('PoWorkspaceObject', { name: `${a.org}/${a.workspaceId}` });
    expect(await workspaceState.exec('SELECT * FROM workspace_state')).toEqual([{ name: 'purged', value: 'true' }]);
    expect(
      await session.exec(
        "SELECT name FROM sqlite_master WHERE type='table' AND name NOT LIKE '_cf_%' AND name NOT LIKE 'sqlite_%' AND name!='__miniflare_do_name'",
      ),
    ).toEqual([]);
    const identity = await server.getWorker().getDurableObjectStorage('PoIdentityObject', { name: issuer });
    expect(await identity.exec("SELECT id FROM identity_outbox WHERE kind='purge' AND payload=?", a.org)).toEqual([]);
    await identity.exec('INSERT INTO identity_outbox (id,kind,payload) VALUES (?,?,?)', 'retry-purge', 'purge', a.org);
    await identity.exec(
      'INSERT INTO identity_outbox (id,kind,payload) VALUES (?,?,?)',
      'stale-materialize',
      'materialize-workspace',
      JSON.stringify({ orgId: a.org, workspaceId: crypto.randomUUID() }),
    );
    await server.fetch('/api/auth/test-arm-outbox', { method: 'POST' });
    await vi.waitFor(
      async () => {
        expect(
          await identity.exec("SELECT id FROM identity_outbox WHERE id IN ('retry-purge','stale-materialize')"),
        ).toEqual([]);
      },
      { timeout: 5000, interval: 100 },
    );
    expect(await network.exec('SELECT * FROM cloud_workspaces')).toEqual([]);
    expect(await session.exec("SELECT name FROM sqlite_master WHERE name='purge_probe'")).toEqual([]);
    // Removing b's membership in a's deleted org advances b's person-wide grant generation.
    // A fresh token still reaches b's untouched personal workspace.
    await renewIdentityToken(b);
    expect((await signed(b, '/api/workspaces')).status).toBe(200);
  });
});
