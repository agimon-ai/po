import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import fs from 'node:fs';
import { createServer, request as httpRequest } from 'node:http';
import { createServer as createHttpsServer } from 'node:https';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';
import { createNodePlatform, NodeExecutionEnv, NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { attestationBytes } from '@agimon-ai/po-web-security';
import { createClientHandshake as rawCreateClientHandshake } from '@agimon-ai/po-web-security/node';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { DEVICE_REGISTER_TAG, DEVICE_STEP_UP_TAG, STEP_UP_HEADER } from '../../../src/exports/remoteContract';
import { deviceRegisterFields, deviceStepUpFields } from '../../../src/services/deviceTrust';
import { createDevProxyStoreAsync } from '../../../src/services/devProxyStore';
import { createRemoteAccessStoreAsync, defaultRemoteStateDir } from '../../../src/services/remoteAccessStore';
import {
  createRemoteRuntime,
  type RemoteRuntime,
  type RemoteRuntimeOptions,
} from '../../../src/services/remoteRuntime';
import { asyncContext, hostCrypto } from '../hostCrypto';

const hostPath = createNodePlatform().path;
const createClientHandshake = () => rawCreateClientHandshake(NodeWebSecurityCryptoLive);

/**
 * The relay's streamed form of the sealed gateway: `x-po-relay-request` holds the sealed envelope of the inner
 * request, the outer body is the inner body, and the inner response comes straight back. Every guard is the sealed
 * gateway's own, so these tests pin what is new (admission, the channel proof, streaming, the marker, cancellation,
 * revocation) and that the old guards still bite.
 */
const trust = { publicKey: Buffer.alloc(32, 7).toString('base64url'), revision: 1 };
const ORIGIN = 'https://cloud.example.com';
const PUBLIC_ORIGIN = 'https://remote.example.com';
const ROUTE = '/api/private-relay/org-1/host-1';
const CAPABILITY = Buffer.alloc(32, 9).toString('base64url');
const REQUEST_HEADER = 'x-po-relay-request';
const RESPONSE_HEADER = 'x-po-relay-response';
const encoder = new TextEncoder();
const decoder = new TextDecoder();
const homes: string[] = [];
const runtimes: RemoteRuntime[] = [];

type ClientChannel = NonNullable<ReturnType<ReturnType<typeof createClientHandshake>['accept']>>;
type Forward = (request: Request) => Promise<Response>;
interface Phone {
  cookie: string;
  device: string;
  channel: ClientChannel;
}

afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(runtimes.splice(0).map((control) => control.close()));
  for (const home of homes.splice(0)) fs.rmSync(home, { recursive: true, force: true });
});

async function runtime(forward: Forward, overrides: Partial<RemoteRuntimeOptions> = {}) {
  const homeDirectory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-relay-stream-'));
  homes.push(homeDirectory);
  const spy = vi.fn(forward);
  const stateDir = defaultRemoteStateDir(hostPath, homeDirectory);
  const env = new NodeExecutionEnv({ cwd: homeDirectory });
  const control = createRemoteRuntime({
    asyncContext,
    hostCrypto,
    webSecurityCrypto: NodeWebSecurityCryptoLive,
    path: hostPath,
    remoteAccessStore: await createRemoteAccessStoreAsync(env, { path: hostPath, stateDir }, BACKGROUND_CONTEXT),
    devProxyStore: await createDevProxyStoreAsync(env, { path: hostPath, stateDir }, BACKGROUND_CONTEXT),
    createRemoteServer: (onRequest, tls) =>
      tls === undefined ? createServer(onRequest) : createHttpsServer(tls, onRequest),
    homeDirectory,
    registrationToken: 'isolated-registration-token',
    bundleTrust: () => trust,
    attestHost: () => 'attestation',
    onNotice: () => undefined,
    forward: spy,
    acceptProtocol: () => true,
    privateRelay: {
      origin: ORIGIN,
      pairingRoute: ROUTE,
      capability: CAPABILITY,
      open: async () => ({ close() {} }),
    },
    ...overrides,
  });
  runtimes.push(control);
  return { control, forward: spy };
}

function call(control: RemoteRuntime, route: string, init: { method?: string; body?: unknown; cookie?: string } = {}) {
  const method = init.method ?? 'GET';
  return control.fetchPrivateRelay(
    new Request(`${ORIGIN}${route}`, {
      method,
      headers: {
        ...(init.cookie === undefined ? {} : { cookie: init.cookie }),
        ...(method === 'GET' ? {} : { 'content-type': 'application/json', origin: ORIGIN }),
      },
      ...(init.body === undefined ? {} : { body: JSON.stringify(init.body) }),
    }),
  );
}

/** A phone paired through the relay. `channel: false` stops before the host opens its HTTP channel. */
async function pairedDevice(control: RemoteRuntime, options: { channel?: boolean } = {}): Promise<Phone> {
  const minted = control.remote.mintPairing()!;
  const claimed = await call(control, '/api/remote/pair', { method: 'POST', body: { code: minted.code } });
  const { requestId } = (await claimed.json()) as { requestId: string };
  expect(control.remote.approve(requestId)).toBe('approved');
  const redeemed = await call(control, `/api/remote/pair/status?request=${requestId}`);
  const approval = (await redeemed.json()) as { hostPublicKey: string };
  const cookie = redeemed.headers.get('set-cookie')!.split(';')[0]!;
  const handshake = createClientHandshake();
  const channel = handshake.accept(approval.hostPublicKey)!;
  if (options.channel !== false) {
    const opened = await call(control, '/api/remote/channel', {
      method: 'POST',
      cookie,
      body: { scope: 'http', clientPublicKey: handshake.publicKey },
    });
    expect(opened.status).toBe(200);
  }
  return { cookie, device: control.remote.authorize(cookie.split('=')[1])!, channel };
}

/** The inner request exactly as a client seals it: version, method, target and headers, with no body. */
const inner = (method: string, target: string, headers: [string, string][] = []) =>
  JSON.stringify({ v: 1, method, target, headers });

function seal(channel: ClientChannel, plaintext: string): string {
  const sealed = channel.seal(encoder.encode(plaintext));
  if (!sealed.ok) throw new Error(`Could not seal the request: ${sealed.failure}.`);
  return JSON.stringify(sealed.envelope);
}

/** A request body whose cancellation is observable, and that produces nothing until read. */
function tracked() {
  let cancelled = false;
  const stream = new ReadableStream<Uint8Array>({
    pull(controller) {
      controller.enqueue(new Uint8Array(1));
    },
    cancel() {
      cancelled = true;
    },
  });
  return { stream, cancelled: () => cancelled };
}

interface StreamInit {
  cookie?: string;
  header: string;
  body?: ReadableStream<Uint8Array> | Uint8Array;
  signal?: AbortSignal;
}

function relayStream(control: RemoteRuntime, init: StreamInit): Promise<Response> {
  return control.fetchPrivateRelay(
    new Request(`${ORIGIN}/api/remote/request`, {
      method: 'POST',
      headers: {
        'content-type': 'application/octet-stream',
        origin: ORIGIN,
        ...(init.cookie === undefined ? {} : { cookie: init.cookie }),
        [REQUEST_HEADER]: init.header,
      },
      ...(init.signal === undefined ? {} : { signal: init.signal }),
      ...(init.body === undefined ? {} : { body: init.body, duplex: 'half' }),
    }),
  );
}

/** One streamed request from a paired phone, sealed with its own channel. */
function go(control: RemoteRuntime, phone: Phone, plaintext: string, extra: Partial<StreamInit> = {}) {
  return relayStream(control, { cookie: phone.cookie, header: seal(phone.channel, plaintext), ...extra });
}

async function open(forward: Forward) {
  const made = await runtime(forward);
  await made.control.remote.enable();
  return { ...made, phone: await pairedDevice(made.control) };
}

const echo: Forward = async (request) =>
  Response.json({
    locality: request.headers.get('x-po-api-caller-locality'),
    device: request.headers.get('x-po-api-caller-device-id'),
    stepUp: request.headers.get('x-po-api-caller-step-up'),
  });

describe('streamed sealed requests over the private relay', () => {
  it('streams a download as the handler produces it, and marks it over any handler value', async () => {
    let push!: ReadableStreamDefaultController<Uint8Array>;
    const { control, phone } = await open(
      async () =>
        new Response(
          new ReadableStream<Uint8Array>({
            start(controller) {
              push = controller;
            },
          }),
          { headers: { 'content-type': 'text/plain', [RESPONSE_HEADER]: '0' } },
        ),
    );
    const response = await go(control, phone, inner('GET', '/api/workspaces/w/file'));
    expect(response.status).toBe(200);
    expect(response.headers.get(RESPONSE_HEADER)).toBe('1');
    expect(response.headers.get('content-type')).toBe('text/plain');
    const reader = response.body!.getReader();
    // The first chunk arrives while the handler is still producing: nothing waited for the whole body.
    push.enqueue(encoder.encode('one'));
    expect(decoder.decode((await reader.read()).value)).toBe('one');
    push.enqueue(encoder.encode('two'));
    push.close();
    expect(decoder.decode((await reader.read()).value)).toBe('two');
    expect((await reader.read()).done).toBe(true);
  });

  it('serves a byte range as the handler answers it', async () => {
    const seen: (string | null)[] = [];
    const { control, phone } = await open(async (request) => {
      seen.push(request.headers.get('range'), request.headers.get('if-match'));
      return new Response('2345', {
        status: 206,
        headers: {
          'content-range': 'bytes 2-5/10',
          'accept-ranges': 'bytes',
          'content-type': 'video/mp4',
          etag: '"v1"',
        },
      });
    });
    const response = await go(
      control,
      phone,
      inner('GET', '/api/workspaces/w/sessions/s/artifacts/content?path=clip.mp4', [
        ['range', 'bytes=2-5'],
        ['if-match', '"v1"'],
      ]),
    );
    expect(response.status).toBe(206);
    expect(response.headers.get('content-range')).toBe('bytes 2-5/10');
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(response.headers.get('etag')).toBe('"v1"');
    expect(response.headers.get(RESPONSE_HEADER)).toBe('1');
    expect(await response.text()).toBe('2345');
    expect(seen).toEqual(['bytes=2-5', '"v1"']);
  });

  it('answers HEAD with its headers and no body', async () => {
    const methods: string[] = [];
    const { control, phone } = await open(async (request) => {
      methods.push(request.method);
      return new Response(null, { headers: { 'content-length': '10', 'accept-ranges': 'bytes' } });
    });
    const response = await go(control, phone, inner('HEAD', '/api/workspaces/w/file'));
    expect(response.status).toBe(200);
    expect(response.headers.get('content-length')).toBe('10');
    expect(response.headers.get('accept-ranges')).toBe('bytes');
    expect(response.headers.get(RESPONSE_HEADER)).toBe('1');
    expect(response.body).toBeNull();
    expect(methods).toEqual(['HEAD']);
  });

  it('streams an upload to the handler as it arrives, never buffered or base64-coded', async () => {
    const chunk = new Uint8Array(1024 * 1024).fill(7);
    const chunks = 9;
    const expected = createHash('sha256');
    for (let index = 0; index < chunks; index += 1) expected.update(chunk);
    let firstSeen!: () => void;
    const first = new Promise<void>((resolve) => (firstSeen = resolve));
    let produced = 0;
    // The second chunk exists only once the handler has the first. A relay that buffered the body before dispatching
    // would wait on this forever.
    const body = new ReadableStream<Uint8Array>({
      async pull(controller) {
        if (produced === 1) await first;
        if (produced === chunks) return controller.close();
        produced += 1;
        controller.enqueue(chunk);
      },
    });
    const seen: Record<string, string | null> = {};
    const { control, phone } = await open(async (request) => {
      seen.type = request.headers.get('content-type');
      seen.length = request.headers.get('content-length');
      const reader = request.body!.getReader();
      const digest = createHash('sha256');
      let bytes = 0;
      for (;;) {
        const { done, value } = await reader.read();
        if (done) break;
        digest.update(value);
        bytes += value.byteLength;
        if (bytes === chunk.byteLength) firstSeen();
      }
      return Response.json({ bytes, sha: digest.digest('hex') });
    });
    const response = await go(
      control,
      phone,
      inner('POST', '/api/workspaces/w/sessions/s/attachments?name=a.bin', [
        ['content-type', 'application/octet-stream'],
      ]),
      { body },
    );
    expect(await response.json()).toEqual({ bytes: chunks * chunk.byteLength, sha: expected.digest('hex') });
    // Past the 8 MiB the buffered path allows: the handlers that read a body keep their own limits.
    expect(chunks * chunk.byteLength).toBeGreaterThan(8 * 1024 * 1024);
    expect(seen).toEqual({ type: 'application/octet-stream', length: null });
  });

  it('serves the host’s own remote routes through the same dispatch', async () => {
    const { control, phone, forward } = await open(echo);
    const response = await go(control, phone, inner('GET', '/api/remote'));
    expect(response.status).toBe(200);
    expect(response.headers.get(RESPONSE_HEADER)).toBe('1');
    expect(((await response.json()) as { state: { status: string } }).state.status).toBe('on');
    expect(forward).not.toHaveBeenCalled();
  });
});

describe('what proves a streamed request', () => {
  it('refuses plaintext metadata, so a cookie alone cannot name a request', async () => {
    const { control, phone, forward } = await open(echo);
    const body = tracked();
    const response = await relayStream(control, {
      cookie: phone.cookie,
      header: inner('GET', '/api/workspaces'),
      body: body.stream,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'The sealed relay request was refused: malformed.' });
    expect(response.headers.get(RESPONSE_HEADER)).toBeNull();
    await vi.waitFor(() => expect(body.cancelled()).toBe(true));
    expect(forward).not.toHaveBeenCalled();
  });

  it('does not let an authenticated inner target change the destination', async () => {
    const { control, phone, forward } = await open(echo);
    for (const target of ['/\\other.example/a', '/prefix/..//other.example/a', '/\t/other.example/a']) {
      const header = seal(phone.channel, inner('GET', target));
      const response = await relayStream(control, { cookie: phone.cookie, header });
      expect(response.status).toBe(400);
      expect(response.headers.get(RESPONSE_HEADER)).toBeNull();
    }
    expect(forward).not.toHaveBeenCalled();
  });

  it('refuses a replayed envelope, and one that was altered', async () => {
    const { control, phone, forward } = await open(echo);
    const header = seal(phone.channel, inner('GET', '/api/workspaces'));
    expect((await relayStream(control, { cookie: phone.cookie, header })).status).toBe(200);
    const replayed = await relayStream(control, { cookie: phone.cookie, header });
    expect(replayed.status).toBe(400);
    expect(await replayed.json()).toEqual({ error: 'The sealed relay request was refused: replay.' });
    expect(replayed.headers.get(RESPONSE_HEADER)).toBeNull();
    const envelope = JSON.parse(seal(phone.channel, inner('GET', '/api/workspaces'))) as { c: string };
    const altered = JSON.stringify({
      ...envelope,
      c: `${envelope.c.slice(0, -2)}${envelope.c.endsWith('A') ? 'B' : 'A'}A`,
    });
    const tampered = await relayStream(control, { cookie: phone.cookie, header: altered });
    expect(tampered.status).toBe(400);
    expect(await tampered.json()).toEqual({ error: 'The sealed relay request was refused: auth.' });
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it('refuses a stolen cookie sealed with a key the host never opened', async () => {
    const { control, phone, forward } = await open(echo);
    const thief = createClientHandshake().accept(control.remote.channelPublicKey()!)!;
    const body = tracked();
    const response = await relayStream(control, {
      cookie: phone.cookie,
      header: seal(thief, inner('GET', '/api/workspaces')),
      body: body.stream,
    });
    expect(response.status).toBe(400);
    expect(await response.json()).toEqual({ error: 'The sealed relay request was refused: auth.' });
    expect(response.headers.get(RESPONSE_HEADER)).toBeNull();
    await vi.waitFor(() => expect(body.cancelled()).toBe(true));
    expect(forward).not.toHaveBeenCalled();
  });

  it('keeps the cookie and channel gates, unmarked and with the body cancelled', async () => {
    const { control, phone, forward } = await open(echo);
    const noChannel = await pairedDevice(control, { channel: false });
    const cases: [string, Phone, string | undefined][] = [
      ['no cookie', phone, undefined],
      ['forged cookie', phone, '__Host-po_device=forged'],
      ['a paired device that never opened the HTTP channel', noChannel, noChannel.cookie],
    ];
    for (const [name, sender, cookie] of cases) {
      const body = tracked();
      const response = await relayStream(control, {
        header: seal(sender.channel, inner('POST', '/api/workspaces/w/file')),
        body: body.stream,
        ...(cookie === undefined ? {} : { cookie }),
      });
      expect(response.status, name).toBe(401);
      expect(response.headers.get(RESPONSE_HEADER), name).toBeNull();
      await vi.waitFor(() => expect(body.cancelled(), name).toBe(true));
    }
    expect(forward).not.toHaveBeenCalled();
    // The same cookie with its channel is let through.
    expect((await go(control, phone, inner('GET', '/api/workspaces'))).status).toBe(200);
  });

  it('is admitted only for the relay carrier, not the local or tunnel listener', async () => {
    const { control, phone, forward } = await open(echo);
    // The local listener meets the header as an ordinary sealed request, whose body is not an envelope.
    const local = await control.fetchLocal(
      new Request('http://po.local/api/remote/request', {
        method: 'POST',
        headers: {
          cookie: phone.cookie,
          [REQUEST_HEADER]: seal(phone.channel, inner('GET', '/api/workspaces')),
          'content-type': 'application/json',
        },
        body: JSON.stringify({}),
      }),
    );
    expect(local.status).toBe(400);
    expect(((await local.json()) as { error: string }).error).toMatch(/sealed request was refused/u);
    expect(local.headers.get(RESPONSE_HEADER)).toBeNull();

    // So does a real public tunnel: a valid cookie, an open channel and a validly sealed header gain nothing.
    const tunnelled = await runtime(async () => Response.json({ reached: true }), {
      privateRelay: undefined,
      launchTunnel: async ({ acceptOrigin }) => {
        acceptOrigin?.(PUBLIC_ORIGIN);
        return { ok: true, publicOrigin: PUBLIC_ORIGIN, stop: async () => undefined };
      },
    });
    await tunnelled.control.remote.enable();
    const port = tunnelled.control.remote.tunnelPort()!;
    const send = (route: string, method: string, headers: Record<string, string>, body?: unknown) =>
      new Promise<{ status: number; text: string; headers: Record<string, string | string[] | undefined> }>(
        (resolve, reject) => {
          const outgoing = httpRequest(
            {
              host: '127.0.0.1',
              port,
              path: route,
              method,
              headers: {
                host: 'remote.example.com',
                ...(method === 'GET' ? {} : { origin: PUBLIC_ORIGIN, 'content-type': 'application/json' }),
                ...headers,
              },
            },
            (response) => {
              const parts: Buffer[] = [];
              response.on('data', (part: Buffer) => parts.push(Buffer.from(part)));
              response.on('end', () =>
                resolve({
                  status: response.statusCode ?? 0,
                  text: Buffer.concat(parts).toString('utf8'),
                  headers: response.headers,
                }),
              );
            },
          );
          outgoing.on('error', reject);
          outgoing.end(body === undefined ? undefined : JSON.stringify(body));
        },
      );
    const minted = tunnelled.control.remote.mintPairing()!;
    const claimed = await send('/api/remote/pair', 'POST', {}, { code: minted.code });
    const { requestId } = JSON.parse(claimed.text) as { requestId: string };
    expect(tunnelled.control.remote.approve(requestId)).toBe('approved');
    const status = await send(`/api/remote/pair/status?request=${requestId}`, 'GET', {});
    const tunnelCookie = String(status.headers['set-cookie']).split(';')[0]!;
    const handshake = createClientHandshake();
    const tunnelChannel = handshake.accept((JSON.parse(status.text) as { hostPublicKey: string }).hostPublicKey)!;
    await send(
      '/api/remote/channel',
      'POST',
      { cookie: tunnelCookie },
      { scope: 'http', clientPublicKey: handshake.publicKey },
    );
    const viaTunnel = await send(
      '/api/remote/request',
      'POST',
      { cookie: tunnelCookie, [REQUEST_HEADER]: seal(tunnelChannel, inner('GET', '/api/workspaces')) },
      {},
    );
    expect(viaTunnel.status).toBe(400);
    expect(viaTunnel.text).toMatch(/sealed request was refused/u);
    expect(viaTunnel.headers[RESPONSE_HEADER]).toBeUndefined();
    expect(tunnelled.forward).not.toHaveBeenCalled();
    expect(forward).not.toHaveBeenCalled();
  });

  it('applies the sealed gateway’s stamps and host-only guard', async () => {
    const { control, phone, forward } = await open(echo);
    const stamped = await go(
      control,
      phone,
      inner('GET', '/api/workspaces', [
        ['x-po-api-caller-locality', 'local'],
        ['x-po-api-caller-device-id', 'forged'],
        ['x-po-api-caller-step-up', 'verified'],
        ['cookie', '__Host-po_device=forged'],
      ]),
    );
    expect(await stamped.json()).toEqual({ locality: 'remote', device: phone.device, stepUp: 'not-required' });
    expect(forward).toHaveBeenCalledTimes(1);
    const body = tracked();
    const hostOnly = await go(control, phone, inner('POST', '/api/workspaces/w/sessions/s/mcp/activity'), {
      body: body.stream,
    });
    expect(hostOnly.status).toBe(403);
    // The gateway decided this, so it is the application's answer.
    expect(hostOnly.headers.get(RESPONSE_HEADER)).toBe('1');
    await vi.waitFor(() => expect(body.cancelled()).toBe(true));
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it('asks a device-key session for a fresh biometric step-up, once per assertion', async () => {
    const { control, phone, forward } = await open(echo);
    const key = () => {
      const pair = generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
      return { ...pair, spki: pair.publicKey.export({ format: 'der', type: 'spki' }).toString('base64url') };
    };
    const signed = (pair: ReturnType<typeof key>, tag: string, fields: readonly string[]) =>
      sign('sha256', attestationBytes(tag, fields), { key: pair.privateKey, dsaEncoding: 'ieee-p1363' }).toString(
        'base64url',
      );
    const identity = key();
    const biometric = key();
    const fields = deviceRegisterFields({
      origin: ORIGIN,
      hostPublicKey: control.remote.channelPublicKey()!,
      sessionDeviceId: phone.device,
      identityPublicKey: identity.spki,
      stepUpPublicKey: biometric.spki,
      platform: 'ios',
    });
    expect(
      (
        await control.remote.registerTrustedDevice(phone.device, {
          platform: 'ios',
          label: 'Phone',
          identityPublicKey: identity.spki,
          stepUpPublicKey: biometric.spki,
          identityProof: signed(identity, DEVICE_REGISTER_TAG, fields),
          stepUpProof: signed(biometric, DEVICE_REGISTER_TAG, fields),
        })
      ).ok,
    ).toBe(true);

    const denied = tracked();
    const refused = await go(control, phone, inner('POST', '/api/workspaces'), { body: denied.stream });
    expect(refused.status).toBe(401);
    expect(await refused.json()).toMatchObject({ action: 'session.create', kind: 'device-key' });
    // A step-up refusal is the application's answer, not a lost device: the marker tells them apart.
    expect(refused.headers.get(RESPONSE_HEADER)).toBe('1');
    await vi.waitFor(() => expect(denied.cancelled()).toBe(true));
    expect(forward).not.toHaveBeenCalled();

    const begun = control.remote.beginDeviceStepUp(phone.device, 'session.create')!;
    const assertion = Buffer.from(
      JSON.stringify({
        ceremonyId: begun.ceremonyId,
        signature: signed(
          biometric,
          DEVICE_STEP_UP_TAG,
          deviceStepUpFields({
            origin: ORIGIN,
            action: 'session.create',
            sessionDeviceId: phone.device,
            challengeId: begun.ceremonyId,
            challenge: begun.challenge,
          }),
        ),
      }),
    ).toString('base64url');
    const create = () => go(control, phone, inner('POST', '/api/workspaces', [[STEP_UP_HEADER, assertion]]));
    const accepted = await create();
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toMatchObject({ stepUp: 'verified' });
    expect((await create()).status).toBe(401);
    expect(forward).toHaveBeenCalledTimes(1);
  });

  it.each(['revoked', 're-keyed'] as const)(
    'refuses a request whose device is %s while its step-up is being checked',
    async (change) => {
      const { control, phone, forward } = await open(echo);
      let finish!: (ok: boolean) => void;
      const settled = new Promise<boolean>((resolve) => (finish = resolve));
      const passkeys = control.remote.passkeys();
      const finishStepUp = vi.fn<typeof passkeys.finishStepUp>(() => settled);
      vi.spyOn(control.remote, 'passkeys').mockReturnValue({ ...passkeys, finishStepUp });
      vi.spyOn(control.remote, 'stepUpRequired').mockReturnValue(true);
      const assertion = Buffer.from(JSON.stringify({ ceremonyId: 'ceremony', response: {} })).toString('base64url');
      const body = tracked();
      const answering = go(control, phone, inner('POST', '/api/workspaces', [[STEP_UP_HEADER, assertion]]), {
        body: body.stream,
      });
      await vi.waitFor(() => expect(finishStepUp).toHaveBeenCalled());
      if (change === 'revoked') expect(await control.remote.revokeDevice(phone.device)).toBe(true);
      else {
        const next = createClientHandshake();
        next.accept(control.remote.channelPublicKey()!);
        const reopened = await call(control, '/api/remote/channel', {
          method: 'POST',
          cookie: phone.cookie,
          body: { scope: 'http', clientPublicKey: next.publicKey },
        });
        expect(reopened.status).toBe(200);
      }
      finish(true);
      const response = await answering;
      expect(response.status).toBe(401);
      // The relay's own refusal: the step-up passed, but the device that asked no longer stands behind the request.
      expect(response.headers.get(RESPONSE_HEADER)).toBeNull();
      await vi.waitFor(() => expect(body.cancelled()).toBe(true));
      expect(forward).not.toHaveBeenCalled();
    },
  );

  it('keeps federation proofs and computer-to-computer routes on the buffered sealed form', async () => {
    const { control, phone, forward } = await open(echo);
    for (const [target, headers] of [
      ['/api/network/capabilities', []],
      ['/api/workspaces', [['x-po-federation-envelope', '{}']]],
      ['/api/workspaces', [['x-po-identity-token', 'token']]],
    ] as [string, [string, string][]][]) {
      const body = tracked();
      const response = await go(control, phone, inner('POST', target, headers), { body: body.stream });
      expect(response.status, target).toBe(400);
      expect(await response.json()).toEqual({ error: 'This request cannot be streamed.' });
      // The relay layer refused: it is not an application answer, so a client may retry on the sealed form.
      expect(response.headers.get(RESPONSE_HEADER), target).toBeNull();
      await vi.waitFor(() => expect(body.cancelled(), target).toBe(true));
    }
    expect(forward).not.toHaveBeenCalled();
  });

  it('refuses a malformed inner request before any dispatch', async () => {
    const { control, phone, forward } = await open(echo);
    const valid = { v: 1, method: 'GET', target: '/api/workspaces', headers: [] };
    const sealedCases: [string, string][] = [
      ['an unknown version', JSON.stringify({ ...valid, v: 2 })],
      ['a sealed body in the metadata', JSON.stringify({ ...valid, body: 'AAAA' })],
      ['an unlisted method', JSON.stringify({ ...valid, method: 'TRACE' })],
      ['a protocol-relative target', JSON.stringify({ ...valid, target: '//evil.example/api/x' })],
      ['a fragment', JSON.stringify({ ...valid, target: '/api/x#frag' })],
      ['the sealed route itself', JSON.stringify({ ...valid, target: '/api/remote/request' })],
      ['the channel route', JSON.stringify({ ...valid, target: '/api/remote/channel' })],
      ['a header that is not a pair', JSON.stringify({ ...valid, headers: [['x']] })],
      ['not json', 'not json'],
    ];
    for (const [name, plaintext] of sealedCases) {
      const body = tracked();
      const response = await go(control, phone, plaintext, { body: body.stream });
      expect(response.status, name).toBe(400);
      expect(response.headers.get(RESPONSE_HEADER), name).toBeNull();
      await vi.waitFor(() => expect(body.cancelled(), name).toBe(true));
    }
    // A header that is not an envelope at all, or that outgrows the carrier's metadata budget.
    for (const [name, header] of [
      ['not json', '{'],
      ['over the metadata budget', seal(phone.channel, inner('GET', '/api/x', [['x-big', 'a'.repeat(13 * 1024)]]))],
    ] as const) {
      const body = tracked();
      const response = await relayStream(control, { cookie: phone.cookie, header, body: body.stream });
      expect(response.status, name).toBe(400);
      expect(response.headers.get(RESPONSE_HEADER), name).toBeNull();
      await vi.waitFor(() => expect(body.cancelled(), name).toBe(true));
    }
    expect(forward).not.toHaveBeenCalled();
    // The header is read only on the exact sealed route: anywhere else it is dropped, not obeyed.
    const closed = await control.fetchPrivateRelay(
      new Request(`${ORIGIN}/api/workspaces`, {
        method: 'GET',
        headers: { cookie: phone.cookie, [REQUEST_HEADER]: seal(phone.channel, inner('GET', '/api/x')) },
      }),
    );
    expect(closed.status).toBe(404);
  });
});

describe('what ends a streamed request', () => {
  it('cancels a request body no handler took, including a GET’s', async () => {
    const { control, phone } = await open(async () => Response.json({ ok: true }));
    const get = tracked();
    expect((await go(control, phone, inner('GET', '/api/workspaces'), { body: get.stream })).status).toBe(200);
    await vi.waitFor(() => expect(get.cancelled()).toBe(true));
    // A handler that never reads it leaves it to be cancelled as well.
    const ignored = tracked();
    await go(control, phone, inner('POST', '/api/workspaces/w/file'), { body: ignored.stream });
    await vi.waitFor(() => expect(ignored.cancelled()).toBe(true));
  });

  async function pendingStream() {
    let signal: AbortSignal | undefined;
    const made = await open(async (request) => {
      signal = request.signal;
      return new Response(
        new ReadableStream<Uint8Array>({
          start(controller) {
            request.signal.addEventListener('abort', () => controller.error(new Error('aborted')));
          },
        }),
      );
    });
    const response = await go(made.control, made.phone, inner('GET', '/api/workspaces/w/file'));
    expect(response.status).toBe(200);
    return { ...made, pending: response.body!.getReader().read(), signal: () => signal };
  }

  it('ends a streamed response when its device is revoked, and aborts the handler', async () => {
    const { control, phone, pending, signal } = await pendingStream();
    expect(await control.remote.revokeDevice(phone.device)).toBe(true);
    await expect(pending).rejects.toThrow('aborted');
    expect(signal()?.aborted).toBe(true);
    // A new request from the revoked cookie reaches nothing.
    expect((await go(control, phone, inner('GET', '/api/workspaces'))).status).toBe(401);
  });

  it('ends a streamed response when remote access is switched off', async () => {
    const { control, pending, signal } = await pendingStream();
    await control.remote.disable();
    await expect(pending).rejects.toThrow('aborted');
    expect(signal()?.aborted).toBe(true);
  });

  it('aborts the handler when the carrier abandons the request', async () => {
    let signal: AbortSignal | undefined;
    const { control, phone } = await open(async (request) => {
      signal = request.signal;
      return Response.json({ ok: true });
    });
    const carrier = new AbortController();
    await go(control, phone, inner('GET', '/api/workspaces'), { signal: carrier.signal });
    expect(signal?.aborted).toBe(false);
    carrier.abort();
    await vi.waitFor(() => expect(signal?.aborted).toBe(true));
  });
});
