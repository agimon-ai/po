import { type IdentityEmailSender, unsendboxEmailSender } from '../emailSender';
import type { IdentityHomeConfig } from '../identityHome';
import { IDENTITY_WEB_ROUTES } from '../identityWebRoutes';

/** Explicit input from po/config's admitted profile environment or a Worker binding. */
export interface IdentityEnvironment {
  PO_IDENTITY_ISSUER?: string;
  PO_IDENTITY_JWT_KEY_WRAP?: string;
  PO_IDENTITY_WEB_RP_ID?: string;
  /** `on` lets hosts link to the private relay through the device sign-in page. Any other value is off. */
  PO_IDENTITY_PRIVATE_RELAY?: string;
  /** Comma-separated addresses or CIDR ranges of the reverse proxies in front of this server. */
  PO_IDENTITY_TRUSTED_PROXIES?: string;
  PO_UNSENDBOX_ENDPOINT?: string;
  PO_UNSENDBOX_ORGANIZATION_ID?: string;
  PO_UNSENDBOX_API_KEY?: string;
  PO_UNSENDBOX_FROM?: string;
  PO_APPLE_CLIENT_ID?: string;
  PO_APPLE_CLIENT_SECRET?: string;
  PO_APPLE_BUNDLE_ID?: string;
  PO_GOOGLE_CLIENT_ID?: string;
  PO_GOOGLE_CLIENT_SECRET?: string;
  PO_MICROSOFT_CLIENT_ID?: string;
  PO_MICROSOFT_CLIENT_SECRET?: string;
  PO_GITHUB_CLIENT_ID?: string;
  PO_GITHUB_CLIENT_SECRET?: string;
}

export function identityConfiguration(environment: IdentityEnvironment) {
  const required = (name: keyof IdentityEnvironment): string => {
    const value = environment[name];
    if (!value) throw new Error(`Identity configuration requires ${name}`);
    return value;
  };
  const socialProviders: NonNullable<IdentityHomeConfig['socialProviders']> = {};
  if (environment.PO_APPLE_CLIENT_ID)
    socialProviders.apple = {
      clientId: required('PO_APPLE_CLIENT_ID'),
      clientSecret: required('PO_APPLE_CLIENT_SECRET'),
      appBundleIdentifier: environment.PO_APPLE_BUNDLE_ID,
    };
  if (environment.PO_GOOGLE_CLIENT_ID)
    socialProviders.google = {
      clientId: required('PO_GOOGLE_CLIENT_ID'),
      clientSecret: required('PO_GOOGLE_CLIENT_SECRET'),
    };
  if (environment.PO_MICROSOFT_CLIENT_ID)
    socialProviders.microsoft = {
      clientId: required('PO_MICROSOFT_CLIENT_ID'),
      clientSecret: required('PO_MICROSOFT_CLIENT_SECRET'),
    };
  if (environment.PO_GITHUB_CLIENT_ID)
    socialProviders.github = {
      clientId: required('PO_GITHUB_CLIENT_ID'),
      clientSecret: required('PO_GITHUB_CLIENT_SECRET'),
    };
  const trustedProxies = (environment.PO_IDENTITY_TRUSTED_PROXIES ?? '')
    .split(',')
    .map((proxy) => proxy.trim())
    .filter(Boolean);
  return {
    trustedProxies,
    config: {
      issuer: required('PO_IDENTITY_ISSUER'),
      jwtKeyWrap: required('PO_IDENTITY_JWT_KEY_WRAP'),
      socialProviders,
      emailPassword: true,
      emailConfigured: !!environment.PO_UNSENDBOX_ENDPOINT,
      deviceSignIn: {
        verificationUri: new URL(IDENTITY_WEB_ROUTES.device, required('PO_IDENTITY_ISSUER')).href,
        clientId: 'po-desktop',
      },
      invitationUrl: new URL(IDENTITY_WEB_ROUTES.invitations, required('PO_IDENTITY_ISSUER')).href,
      ...(environment.PO_IDENTITY_WEB_RP_ID
        ? { webPasskeys: { rpID: environment.PO_IDENTITY_WEB_RP_ID, origin: required('PO_IDENTITY_ISSUER') } }
        : {}),
      ...(environment.PO_IDENTITY_PRIVATE_RELAY === 'on' ? { privateRelay: true } : {}),
      ...(environment.PO_APPLE_CLIENT_ID
        ? {
            apple: {
              clientId: environment.PO_APPLE_BUNDLE_ID ?? required('PO_APPLE_CLIENT_ID'),
              clientSecret: required('PO_APPLE_CLIENT_SECRET'),
              audiences: [
                required('PO_APPLE_CLIENT_ID'),
                environment.PO_APPLE_BUNDLE_ID ?? required('PO_APPLE_CLIENT_ID'),
              ],
            },
          }
        : {}),
    } satisfies IdentityHomeConfig,
    // No mail service configured: identity still starts, and only a send fails, naming what to set.
    email: environment.PO_UNSENDBOX_ENDPOINT
      ? unsendboxEmailSender({
          endpoint: required('PO_UNSENDBOX_ENDPOINT'),
          organizationId: required('PO_UNSENDBOX_ORGANIZATION_ID'),
          apiKey: required('PO_UNSENDBOX_API_KEY'),
          from: required('PO_UNSENDBOX_FROM'),
        })
      : unconfiguredEmailSender,
  };
}

const unconfiguredEmailSender: IdentityEmailSender = {
  send: () => Promise.reject(new Error('Identity email is not configured: set PO_UNSENDBOX_ENDPOINT and its keys')),
};
