import { sso } from '@better-auth/sso';
import { betterAuth } from 'better-auth';

// Gate fixture only: no production store, external IdP, or user credentials.
function createAuth(cert: string) {
  return betterAuth({
    baseURL: 'https://identity.example',
    secret: 'g5-test-only-secret-not-for-production-use',
    plugins: [
      sso({
        saml: { allowIdpInitiated: true },
        defaultSSO: [
          {
            providerId: 'g5',
            domain: 'example.com',
            samlConfig: {
              issuer: 'https://identity.example',
              cert,
              entryPoint: 'https://idp.example/sso',
              idpMetadata: { entityID: 'https://idp.example' },
              wantAssertionsSigned: true,
            },
          },
        ],
      }),
    ],
  });
}

let auth: ReturnType<typeof createAuth>;

export const worker = {
  fetch(request: Request, env: { IDP_CERT: string }): Promise<Response> {
    auth ??= createAuth(env.IDP_CERT);
    return auth.handler(request);
  },
};

export default worker;
