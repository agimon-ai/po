import { generateKeyPairSync, sign } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';

import { nodeWebSecurityCrypto } from '@agimon-ai/po-host-node';
import type { NetworkRosterState } from '@agimon-ai/po-mesh';
import { federationDigest, federationKeyThumbprint, signEnvelope } from '@agimon-ai/po-web-security/deviceProof';
import { expect, it, onTestFinished, vi } from 'vitest';

import { verifyAndRouteChat } from '../src/composition/cloudChat';
import { cloudProof, cloudRoute } from '../src/composition/cloudRouting';

it('verifies a Node-targeted device request before sealed delivery and fails closed on replay or revocation', async () => {
  const { cloudChatRelay } = await import(
    new URL('../../po-cli/tests/server/federationChatRelay.ts', import.meta.url).href
  );
  const keys = () => generateKeyPairSync('ec', { namedCurve: 'prime256v1' });
  const node = keys(),
    device = keys(),
    identity = keys();
  const publicKey = (pair: typeof node) => pair.publicKey.export({ type: 'spki', format: 'der' }).toString('base64url');
  const hostId = publicKey(node),
    devicePublicKey = publicKey(device);
  const issuer = 'https://identity.example',
    subject = 'participant',
    networkId = 'personal-org';
  const canonicalTarget = '/api/workspaces/workspace/sessions/room/chat/post';
  const body = '{ "text": "private-canary" }';
  const now = Date.now();
  const encode = (value: unknown) => Buffer.from(JSON.stringify(value)).toString('base64url');
  const jwk = identity.publicKey.export({ format: 'jwk' });
  const unsigned =
    encode({ alg: 'ES256', kid: 'issuer' }) +
    '.' +
    encode({
      iss: issuer,
      sub: subject,
      aud: networkId,
      org: networkId,
      org_role: 'member',
      cnf: { jkt: federationKeyThumbprint(devicePublicKey, nodeWebSecurityCrypto) },
      iat: Math.floor(now / 1000),
      exp: Math.floor(now / 1000) + 600,
      jti: crypto.randomUUID(),
      revocation_epoch: 0,
    });
  const token =
    unsigned +
    '.' +
    sign('sha256', Buffer.from(unsigned), { key: identity.privateKey, dsaEncoding: 'ieee-p1363' }).toString(
      'base64url',
    );
  const deliver = vi.fn(async (request: Request) =>
    Response.json({ headers: Object.fromEntries(request.headers), body: await request.text() }),
  );
  const relay = await cloudChatRelay(hostId, node.privateKey, deliver);
  const db = new DatabaseSync(':memory:');
  onTestFinished(() => {
    relay.close();
    db.close();
  });
  const storage = {
    sql: {
      exec(query: string, ...args: string[]) {
        const rows = db.prepare(query).all(...args);
        return { toArray: () => rows };
      },
    },
  } as unknown as Parameters<typeof verifyAndRouteChat>[1]['storage'];
  const roster = {
    networkId,
    hosts: [{ networkId, hostId, owner: { issuer, subject: 'other' } }],
    hostTrust: { [hostId]: 'issuer-member' },
    tombstones: [] as string[],
  } as NetworkRosterState;
  const member = vi.fn(async (id: string) => id === subject);
  const refresh = vi.fn(async () => roster);
  let crossPersonChat = true,
    sealedRelay = true,
    deviceRevoked = false;
  const proof = () =>
    signEnvelope(
      device.privateKey,
      'po/request/v1',
      {
        issuer,
        subject,
        tokenHash: federationDigest(token, nodeWebSecurityCrypto),
        deviceKeyId: 'phone',
        destinationHostId: hostId,
        networkId,
        workspaceId: 'workspace',
        sessionId: 'room',
        method: 'POST',
        canonicalTarget,
        bodyDigest: federationDigest(body, nodeWebSecurityCrypto),
        nonce: crypto.randomUUID(),
        issuedAt: now,
        expiresAt: now + 60000,
      },
      nodeWebSecurityCrypto,
    );
  async function send(envelope = proof(), text = body, extra = {}) {
    const request = new Request(issuer + canonicalTarget, {
      method: 'POST',
      body: text,
      headers: {
        authorization: 'Bearer ' + token,
        'x-po-envelope': JSON.stringify(envelope),
        cookie: 'unsafe',
        'x-po-api-caller-federation': 'unsafe',
        ...extra,
      },
    });
    const input = cloudProof(request, cloudRoute(request)!);
    const result = await verifyAndRouteChat(
      request,
      {
        storage,
        input,
        bodyMode: 'json',
        ports: {
          crypto: nodeWebSecurityCrypto,
          hostId: 'po-cloud',
          now: Date.now,
          issuer: async () => ({
            issuer,
            fetchedAt: now,
            jwks: { keys: [{ x: jwk.x!, y: jwk.y!, kty: 'EC', crv: 'P-256', kid: 'issuer' }] },
          }),
          fetchJwks: async () => {
            throw Error();
          },
          saveIssuer: async () => {},
          authority: async () => ({ trust: 'approved', deviceRevoked, devicePublicKey, revocationEpoch: 0 }),
          hostKey: async () => undefined,
          authorize: async () => false,
        },
      },
      {
        crossPersonChat,
        sealedRelay,
        member,
        refresh,
        transport: () => ({
          request: async (target, value) => {
            expect(target).toEqual({ networkId, hostId });
            return relay.request(value);
          },
        }),
      },
    );
    if (!(result instanceof Response)) throw Error('Unexpected local dispatch');
    return result;
  }
  const signed = proof();
  const response = await send(signed);
  expect(response.status).toBe(200);
  expect(await response.json()).toEqual({
    headers: {
      'content-type': 'application/json',
      'x-po-identity-token': token,
      'x-po-federation-envelope': JSON.stringify(signed),
    },
    body,
  });
  expect(relay.wire.join('')).not.toContain(token);
  expect(relay.wire.join('')).not.toContain('private-canary');
  expect((await send(signed)).status).toBe(404);
  expect((await send(proof(), '{}')).status).toBe(404);
  expect((await send(proof(), body, { 'x-po-federation-grant': '{}' })).status).toBe(404);
  sealedRelay = false;
  expect((await send()).status).toBe(404);
  sealedRelay = true;
  crossPersonChat = false;
  expect((await send()).status).toBe(404);
  crossPersonChat = true;
  deviceRevoked = true;
  expect((await send()).status).toBe(404);
  deviceRevoked = false;
  member.mockResolvedValueOnce(false);
  expect((await send()).status).toBe(404);
  expect(refresh).toHaveBeenCalledTimes(1);
  roster.hosts[0]!.owner.issuer = 'https://other.example';
  expect((await send()).status).toBe(404);
  roster.hosts[0]!.owner.issuer = issuer;
  roster.tombstones.push(hostId);
  expect((await send()).status).toBe(404);
  expect(deliver).toHaveBeenCalledTimes(1);
});
