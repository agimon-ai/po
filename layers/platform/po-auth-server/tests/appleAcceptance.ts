import type { PoSqliteService } from '@agimon-ai/po-core/platform';
import type { WebSecurityCryptoInput } from '@agimon-ai/po-web-security/deviceProof';

import { createIdentityHome } from '../src/exports';

export interface AppleFixture {
  jwks: unknown;
  token: string;
  wrongAudience: string;
  exchanged: string;
}

/** The real package on either host. Only Apple's HTTP endpoints and email delivery are fake. */
export async function appleAcceptance(
  sqlite: PoSqliteService,
  fixture: AppleFixture,
  webSecurityCrypto: WebSecurityCryptoInput,
) {
  let used = false;
  let outage = true;
  let time = Date.now();
  let revocations = 0;
  const home = await createIdentityHome(
    {
      issuer: 'http://localhost:3000',
      jwtKeyWrap: 'apple-test-identity-key-wrap-0123456789',
      filename: ':memory:',
      socialProviders: {
        apple: { clientId: 'ai.po.app', clientSecret: 'fake-apple-client-secret', appBundleIdentifier: 'ai.po.app' },
      },
      apple: { clientId: 'ai.po.app', clientSecret: 'fake-apple-client-secret', audiences: ['ai.po.app'] },
    },
    {
      crypto: webSecurityCrypto,
      sqlite,
      purgeAccount: async ({ subject }) => ({ status: 'complete', receipt: subject }),
      now: () => time,
      email: { async send() {} },
      appleFetch: async (url, options) => {
        const target = typeof url === 'string' ? url : url instanceof URL ? url.href : url.url;
        const body = options?.body instanceof URLSearchParams ? options.body : new URLSearchParams();
        if (target.endsWith('/auth/keys')) return Response.json(fixture.jwks);
        if (target.endsWith('/auth/token')) {
          if (used || body.get('code') !== 'one-use-code') return new Response('invalid code', { status: 400 });
          used = true;
          return Response.json({ refresh_token: 'private-refresh-token', id_token: fixture.exchanged });
        }
        if (target.endsWith('/auth/revoke')) {
          if (outage) return new Response('provider outage', { status: 503 });
          if (body.get('token') !== 'private-refresh-token') throw new Error('Wrong revocation credential');
          revocations += 1;
          return new Response('{}');
        }
        throw new Error('Unexpected provider endpoint');
      },
    },
  );
  const signIn = (token: string, code?: string, nonce = 'nonce') =>
    home.fetch(
      new Request('http://localhost:3000/api/auth/sign-in/social', {
        method: 'POST',
        headers: { 'content-type': 'application/json', origin: 'http://localhost:3000' },
        body: JSON.stringify({
          provider: 'apple',
          idToken: { token, nonce },
          ...(code ? { authorizationCode: code } : {}),
        }),
      }),
    );
  try {
    const missing = (await signIn(fixture.token)).status;
    const wrongNonce = (await signIn(fixture.token, 'one-use-code', 'wrong')).status;
    const wrongAudience = (await signIn(fixture.wrongAudience, 'one-use-code')).status;
    const accepted = await signIn(fixture.token, 'one-use-code');
    const details = (await accepted.clone().json()) as { user?: { id: string }; error?: string };
    if (accepted.status !== 200 || !details.user)
      throw new Error(`Apple sign-in failed: ${accepted.status} ${JSON.stringify(details)}`);
    const stored = await home.database.get<{ ciphertext: string }>('SELECT ciphertext FROM identity_apple');
    const encrypted = !!stored && !stored.ciphertext.includes('private-refresh-token');
    const reused = (await signIn(fixture.token, 'one-use-code')).status;
    const deleted = await home.fetch(
      new Request('http://localhost:3000/api/auth/delete-account', {
        method: 'POST',
        headers: { cookie: accepted.headers.get('set-cookie')!.split(';')[0], origin: 'http://localhost:3000' },
      }),
    );
    const retained = (await home.database.get<{ n: number }>('SELECT count(*) AS n FROM identity_outbox'))!.n;
    const rowsGone = !(await home.database.get('SELECT id FROM user WHERE id = ?', details.user.id));
    outage = false;
    time += 1000;
    await home.drainOutbox();
    const pending = (await home.database.get<{ n: number }>('SELECT count(*) AS n FROM identity_outbox'))!.n;
    return {
      missing,
      wrongNonce,
      wrongAudience,
      accepted: accepted.status,
      encrypted,
      reused,
      deleted: deleted.status,
      retained,
      rowsGone,
      revocations,
      pending,
    };
  } finally {
    await home.close();
  }
}
