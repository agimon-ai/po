import { copyFileSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { resolve } from 'node:path';

import { exportJWK, generateKeyPair, SignJWT } from 'jose';
import { build } from 'tsdown';
import { afterAll, beforeAll, expect, it } from 'vitest';
import { createTestHarness } from 'wrangler';

import { edgeInputOptions } from '../../edgeBuild';

const root = mkdtempSync(resolve(tmpdir(), 'po-identity-'));

beforeAll(async () => {
  // Resolve the same workerd crypto bindings as the deployed Worker, not the Node package exports.
  await build({
    entry: { worker: resolve(import.meta.dirname, 'worker.ts') },
    outDir: root,
    config: false,
    clean: true,
    dts: false,
    format: 'esm',
    platform: 'neutral',
    logLevel: 'silent',
    ...edgeInputOptions([]),
  });
  copyFileSync(resolve(import.meta.dirname, 'wrangler.jsonc'), resolve(root, 'wrangler.jsonc'));
});

afterAll(() => rmSync(root, { recursive: true, force: true }));

function harness() {
  return createTestHarness({ root, workers: [{ configPath: 'wrangler.jsonc' }] });
}

it('identity package verifies Apple mock JWKS and deletion/revocation on DO SQLite', async () => {
  const { privateKey, publicKey } = await generateKeyPair('RS256', { extractable: true });
  const token = (audience: string) =>
    new SignJWT({ email: 'apple@example.com', email_verified: true, nonce: 'nonce' })
      .setProtectedHeader({ alg: 'RS256', kid: 'mock-apple' })
      .setIssuer('https://appleid.apple.com')
      .setSubject('apple-person')
      .setAudience(audience)
      .setIssuedAt()
      .setExpirationTime('5m')
      .sign(privateKey);
  const server = harness();
  try {
    await server.listen();
    const response = await server.fetch('/', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({
        jwks: { keys: [{ ...(await exportJWK(publicKey)), kid: 'mock-apple', alg: 'RS256' }] },
        token: await token('ai.po.app'),
        wrongAudience: await token('wrong'),
        exchanged: await token('ai.po.app'),
      }),
    });
    const result = await response.json();
    expect(response.status, JSON.stringify(result)).toBe(200);
    expect(result).toEqual({
      missing: 400,
      wrongNonce: 401,
      wrongAudience: 401,
      accepted: 200,
      encrypted: true,
      reused: 401,
      deleted: 200,
      retained: 1,
      rowsGone: true,
      revocations: 1,
      pending: 0,
    });
  } finally {
    await server.close();
  }
});

it('device recovery uses the real Worker KDF and survives reconstruction on DO SQLite', async () => {
  const server = harness();
  try {
    await server.listen();
    const response = await server.fetch('/trust', { method: 'POST' });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    expect(JSON.parse(text)).toEqual({
      envelopeRoundTrip: true,
      codeRecovery: 200,
      cancel: 200,
      restored: true,
      early: false,
      completed: true,
      epoch: 2,
      pushes: 4,
      completionEmails: 2,
      idle: true,
    });
  } finally {
    await server.close();
  }
});

it('host device-key lookup enforces registry scope, freshness and durable replay on DO SQLite', async () => {
  const server = harness();
  try {
    await server.listen();
    const refused = await server.fetch('/api/auth/device-key', { method: 'POST', body: '{}' });
    expect(refused.status).toBe(404);
    expect(await refused.json()).toEqual({ error: 'Not found' });
    const feed = await server.fetch('/api/auth/revocations');
    expect(feed.status).toBe(200);
    expect(await feed.json()).toEqual([]);
    const response = await server.fetch('/device-key', { method: 'POST' });
    const text = await response.text();
    expect(response.status, text).toBe(200);
    const result = JSON.parse(text);
    expect(result.refusals).toEqual(Array.from({ length: 12 }, () => ({ status: 404, body: '{"error":"Not found"}' })));
    expect(result).toMatchObject({
      claimed: 200,
      accepted: 200,
      correctKey: true,
      adapter: true,
      multiOrg: true,
      member: 200,
      revoked: true,
      recovered: 200,
      epoch: 2,
      feed: 200,
    });
  } finally {
    await server.close();
  }
});
