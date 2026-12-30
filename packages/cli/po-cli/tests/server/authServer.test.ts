import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { identityConfiguration } from '@agimon-ai/po-auth-server';
import { serverPlugin } from '@agimon-ai/po-auth-server/extensions/server';
import { createHeadlessHub } from '@agimon-ai/po-core/headlessHub';
import { poProtocol } from '@agimon-ai/po-core/protocolTransport';
import { PO_HOST_TEAM_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Logger, Tracer } from 'effect';
import { expect, it, vi } from 'vitest';

import { serveHeadlessServer } from '../../src/builders/server/headlessServer';

it('a normal server composes identity with no session po/config; an unselected layer keeps the attach gate', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'po-identity-'));
  const spans: Tracer.Span[] = [];
  let failTrace = false;
  const tracer = Tracer.make({
    span(options) {
      const span = Tracer.nativeTracer.span(options);
      if (options.name === 'po_identity.request') {
        if (failTrace) throw new Error('Tracer unavailable');
        spans.push(span);
      }
      return span;
    },
  });
  const hub = createHeadlessHub({
    platform: {
      ...createNodePlatform(),
      telemetry: { tracer, logger: Logger.make(() => undefined), endpointSource: 'none', flush: async () => {} },
    },
    manager: { closeSession: async () => {} } as never,
  });
  const server = await serveHeadlessServer({
    protocol: poProtocol,
    headlessHub: hub,
    port: 0,
    token: 'attach-secret',
  });
  const changed = vi.fn();
  const host = await hub.sessionParentScope(undefined);
  const audit = vi.fn();
  await host.bind(PO_HOST_TEAM_CONTRACT, { setSource: () => () => {}, changed, audit });
  try {
    expect((await fetch(`${server.url}/api/auth/jwks`)).status).toBe(401);
    await hub.serveScope(
      {
        scope: 'host',
        homeDirectory: directory,
        environment: {
          PO_IDENTITY_ISSUER: 'http://localhost:3000',
          PO_IDENTITY_JWT_KEY_WRAP: 'node-server-test-key-wrap-0123456789',
          PO_UNSENDBOX_ENDPOINT: 'https://email.invalid',
          PO_UNSENDBOX_ORGANIZATION_ID: 'test-org',
          PO_UNSENDBOX_API_KEY: 'test-only-key',
          PO_UNSENDBOX_FROM: 'po@example.com',
        },
        onNotice: () => {},
      },
      [serverPlugin],
    );
    const jwks = await fetch(`${server.url}/api/auth/jwks`);
    expect(jwks.status, await jwks.clone().text()).toBe(200);
    expect(await jwks.json()).toMatchObject({ keys: expect.any(Array) });
    const bootstrap = await (await fetch(`${server.url}/api/auth/bootstrap`)).json();
    expect(bootstrap).toMatchObject({ cloud: false, methods: { emailPassword: true, deviceSignIn: true } });
    const page = await fetch(`${server.url}/api/auth/browser/sign-in`);
    expect(page.status).toBe(200);
    expect(await page.text()).toContain('Sign in to Po');
    const refused = await fetch(`${server.url}/api/account/settings?org=private-org`);
    expect(refused.status).toBe(401);
    expect(await refused.json()).toEqual({ error: 'Sign in required' });
    expect(spans.map((span) => [...span.attributes])).toEqual([
      [['outcome', 'allowed']],
      [['outcome', 'allowed']],
      [['outcome', 'allowed']],
      [['outcome', 'refused']],
    ]);
    failTrace = true;
    const device = await fetch(`${server.url}/api/auth/device/code`, {
      method: 'POST',
      headers: { origin: 'http://localhost:3000', 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: 'po-desktop' }),
    });
    expect(device.status, await device.clone().text()).toBe(200);
    expect(await device.json()).toMatchObject({ verification_uri: 'http://localhost:3000/api/auth/browser/device' });
    expect(changed).not.toHaveBeenCalled();
    expect(audit).toHaveBeenCalledExactlyOnceWith({
      action: 'POST',
      resource: '/api/auth/device/code',
      outcome: 'allowed',
    });
    expect((await fetch(`${server.url}/api/workspaces`)).status).toBe(401);
  } finally {
    await server.close();
    await hub.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('a Node server with no identity environment starts on defaults and keeps its generated key wrap and issuer', async () => {
  const directory = await mkdtemp(path.join(tmpdir(), 'po-identity-defaults-'));
  const hub = createHeadlessHub({ platform: createNodePlatform(), manager: { closeSession: async () => {} } as never });
  const server = await serveHeadlessServer({
    protocol: poProtocol,
    headlessHub: hub,
    port: 0,
    token: 'attach-secret',
  });
  const notices: string[] = [];
  try {
    await hub.serveScope(
      { scope: 'host', homeDirectory: directory, environment: {}, onNotice: (notice) => notices.push(notice) },
      [serverPlugin],
    );
    expect((await fetch(`${server.url}/api/auth/jwks`)).status).toBe(200);
    const device = await fetch(`${server.url}/api/auth/device/code`, {
      method: 'POST',
      headers: { origin: 'http://localhost:7533', 'content-type': 'application/json' },
      body: JSON.stringify({ client_id: 'po-desktop' }),
    });
    expect(await device.json()).toMatchObject({ verification_uri: 'http://localhost:7533/api/auth/browser/device' });
    const files = await readdir(directory, { recursive: true });
    const keyFile = files.find((file) => file.endsWith('identity-key-wrap'));
    expect(keyFile).toBeDefined();
    const keyPath = path.join(directory, keyFile!);
    expect(await readFile(keyPath, 'utf8')).toMatch(/^[0-9a-f]{64}$/u);
    if (process.platform !== 'win32') expect((await stat(keyPath)).mode & 0o077).toBe(0);
    // The issuer is stored once, so a later start on another port keeps every token and passkey valid.
    const issuerFile = files.find((file) => file.endsWith('identity-issuer'));
    expect(await readFile(path.join(directory, issuerFile!), 'utf8')).toBe('http://localhost:7533');
    // This test server is on a random port, so the person is told why sign-in may point elsewhere.
    expect(notices.some((notice) => notice.includes('but this server answers on port'))).toBe(true);
    // No mail is set up, so the first owner gets a one-time link instead of public sign-up.
    expect(notices.some((notice) => /\/api\/auth\/browser\/owner#[0-9a-f]{64}$/u.test(notice))).toBe(true);
  } finally {
    await server.close();
    await hub.close();
    await rm(directory, { recursive: true, force: true });
  }
});

it('missing configuration names the required key, not a secret value', async () => {
  expect(() => identityConfiguration({})).toThrow('PO_IDENTITY_ISSUER');
  expect(() => identityConfiguration({ PO_IDENTITY_ISSUER: 'https://identity.test' })).toThrow(
    'PO_IDENTITY_JWT_KEY_WRAP',
  );
  // Mail is optional as a whole, but a partly configured service still fails at start.
  const base = { PO_IDENTITY_ISSUER: 'https://identity.test', PO_IDENTITY_JWT_KEY_WRAP: 'k'.repeat(32) };
  await expect(identityConfiguration(base).email.send({ to: 'a@b.co', subject: 's', text: 't' })).rejects.toThrow(
    'PO_UNSENDBOX_ENDPOINT',
  );
  expect(() => identityConfiguration({ ...base, PO_UNSENDBOX_ENDPOINT: 'https://email.invalid' })).toThrow(
    'PO_UNSENDBOX_ORGANIZATION_ID',
  );
});
