import type { AuthBootstrap } from '@agimon-ai/po-core';
import { NodeWebSecurityCryptoLive } from '@agimon-ai/po-host-node';
import { openNodeSqliteDatabase } from '@agimon-ai/po-host-node';
import { afterEach, expect, it } from 'vitest';

import { createIdentityHome } from '../src/exports';
import { OWNER_BOOTSTRAP_PATH, OWNER_BOOTSTRAP_TTL_MS } from '../src/services/identityHome';
import { IDENTITY_WEB_ROUTES, identityWebResponse } from '../src/services/identityWebRoutes';

const issuer = 'http://localhost:3000';
const homes: Awaited<ReturnType<typeof createIdentityHome>>[] = [];
afterEach(async () => {
  for (const home of homes.splice(0)) await home.close();
});

/** A host with no mail service, as a fresh self-hosted server without PO_UNSENDBOX_* runs. */
async function setup() {
  let time = 1_700_000_000_000;
  const home = await createIdentityHome(
    {
      issuer,
      jwtKeyWrap: 'test-only-identity-wrap-secret-0123456789',
      filename: ':memory:',
      emailPassword: true,
      emailConfigured: false,
    },
    {
      crypto: NodeWebSecurityCryptoLive,
      sqlite: { abiVersion: 1 as const, open: (file: string) => openNodeSqliteDatabase(file) },
      email: { send: () => Promise.reject(new Error('no mail')) },
      now: () => time,
    },
  );
  homes.push(home);
  const call = (path: string, body: unknown, origin = issuer) =>
    home.fetch(
      new Request(`${issuer}${path}`, {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin },
        body: JSON.stringify(body),
      }),
    );
  const owner = (token: string, email = 'ada@example.com') =>
    call(OWNER_BOOTSTRAP_PATH, { token, email, name: 'Ada', password: 'correct horse' });
  return { home, call, owner, advance: (ms: number) => (time += ms) };
}

it('offers no mailed method or public sign-up when mail is not set up', async () => {
  const s = await setup();
  const bootstrap = (await (await s.home.fetch(new Request(`${issuer}/api/auth/bootstrap`))).json()) as AuthBootstrap;
  expect(bootstrap.methods).toMatchObject({
    emailPassword: true,
    magicLink: false,
    emailOtp: false,
    emailConfigured: false,
  });
  const signUp = await s.call('/api/auth/sign-up/email', {
    email: 'eve@example.com',
    password: 'password1',
    name: 'Eve',
  });
  expect(signUp.ok).toBe(false);
  expect((await s.call('/api/auth/sign-in/magic-link', { email: 'eve@example.com' })).status).toBe(404);
  const page = await identityWebResponse(new Request(`${issuer}${IDENTITY_WEB_ROUTES.signIn}`), s.home);
  expect(await page!.text()).not.toContain('id="mode"');
});

it('creates one confirmed owner from a fresh, single-use link that then signs in with its password', async () => {
  const s = await setup();
  const stale = (await s.home.ownerBootstrap.issue())!;
  const token = (await s.home.ownerBootstrap.issue())!;
  expect(token).toMatch(/^[0-9a-f]{64}$/u);
  // Each issue replaces the last, as each restart does.
  expect((await s.owner(stale)).status).toBe(410);
  expect((await s.owner(token, 'not-an-email')).status).toBe(400);
  expect((await s.owner(token)).status).toBe(200);
  expect((await s.owner(token)).status).toBe(410);
  const signIn = await s.call('/api/auth/sign-in/email', { email: 'ada@example.com', password: 'correct horse' });
  expect(signIn.status, await signIn.clone().text()).toBe(200);
  // An owner exists, so no further link is printed.
  expect(await s.home.ownerBootstrap.issue()).toBeUndefined();
});

it('refuses an expired link and a request from another origin', async () => {
  const s = await setup();
  const token = (await s.home.ownerBootstrap.issue())!;
  expect((await s.call(OWNER_BOOTSTRAP_PATH, { token }, 'https://evil.example')).status).toBe(403);
  s.advance(OWNER_BOOTSTRAP_TTL_MS);
  expect((await s.owner(token)).status).toBe(410);
});
