import { Hex } from 'effect/encoding';
import { createRemoteJWKSet, customFetch, jwtVerify } from 'jose';

export interface AppleTokenConfig {
  clientId: string;
  clientSecret: string;
  audiences: string[];
}

/** Provider credentials and refresh tokens remain at the issuer, never in a Po session response. */
export function appleTokenService(config: AppleTokenConfig, transport: typeof fetch = fetch) {
  const keys = createRemoteJWKSet(new URL('https://appleid.apple.com/auth/keys'), { [customFetch]: transport });
  async function verify(token: string, nonce?: string) {
    const { payload } = await jwtVerify(token, keys, {
      issuer: 'https://appleid.apple.com',
      audience: config.audiences,
      algorithms: ['RS256'],
      maxTokenAge: '1h',
    });
    if (
      !payload.sub ||
      !nonce ||
      (payload.nonce !== nonce &&
        payload.nonce !==
          Hex.encode(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(nonce)))))
    )
      throw new Error('Invalid Apple identity');
    return payload;
  }
  return {
    async verifyIdToken(this: void, token: string, nonce?: string): Promise<boolean> {
      try {
        await verify(token, nonce);
        return true;
      } catch {
        return false;
      } // Untrusted provider proof fails closed, without logging claims.
    },
    async exchangeNative(token: string, nonce: string, authorizationCode: string) {
      const identity = await verify(token, nonce);
      const response = await transport('https://appleid.apple.com/auth/token', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          code: authorizationCode,
          grant_type: 'authorization_code',
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error('Apple authorization failed');
      const result = (await response.json()) as { refresh_token?: string; id_token?: string };
      if (!result.refresh_token || !result.id_token) throw new Error('Apple revocation credential missing');
      const exchanged = await jwtVerify(result.id_token, keys, {
        issuer: 'https://appleid.apple.com',
        audience: config.clientId,
        algorithms: ['RS256'],
      });
      if (exchanged.payload.sub !== identity.sub) throw new Error('Apple subject mismatch');
      return { subject: identity.sub!, refreshToken: result.refresh_token };
    },
    async revoke(refreshToken: string) {
      const response = await transport('https://appleid.apple.com/auth/revoke', {
        method: 'POST',
        headers: { 'content-type': 'application/x-www-form-urlencoded' },
        body: new URLSearchParams({
          client_id: config.clientId,
          client_secret: config.clientSecret,
          token: refreshToken,
          token_type_hint: 'refresh_token',
        }),
        signal: AbortSignal.timeout(10_000),
      });
      if (!response.ok) throw new Error('Apple revocation pending');
    },
  };
}
