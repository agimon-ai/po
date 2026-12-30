import { createHostedAccount, createPhoneAccount } from '@agimon-ai/po-identity/phone';
import { createTeamClient, type TeamClient, teamRequestOver } from '@agimon-ai/po-identity/team';
import * as AppleAuthentication from 'expo-apple-authentication';
import Constants from 'expo-constants';
import * as SecureStore from 'expo-secure-store';
import * as WebBrowser from 'expo-web-browser';
import { fetch as nativeFetch } from 'expo/fetch';

import * as deviceKey from '../../../modules/po-device-key';
import type { CloudHostRecord } from '../cloudHosts';
import { purgeHostSnapshots } from '../hostSnapshots';

export type { AccountClient } from '@agimon-ai/po-identity/phone';

/**
 * po-identity owns the phone's account: its Better Auth client, storage, trust and grants. This file
 * only lends it the phone's platform capabilities.
 */
/** Expo sends expo-origin; the host guard also requires the admitted native Origin. */
const APP_ORIGIN = 'po://';
const fetchNative = (input: string | URL | Request, init?: RequestInit) => {
  const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
  headers.set('origin', APP_ORIGIN);
  return nativeFetch(
    input as Parameters<typeof nativeFetch>[0],
    { ...init, headers } as Parameters<typeof nativeFetch>[1],
  );
};

const account = createPhoneAccount({
  keys: deviceKey,
  secureStore: SecureStore,
  fetch: fetchNative,
  async appleCredential(nonce) {
    if (!(await AppleAuthentication.isAvailableAsync())) return undefined;
    return AppleAuthentication.signInAsync({
      nonce,
      requestedScopes: [
        AppleAuthentication.AppleAuthenticationScope.EMAIL,
        AppleAuthentication.AppleAuthenticationScope.FULL_NAME,
      ],
    });
  },
  completeAuthSession: () => {
    WebBrowser.maybeCompleteAuthSession();
  },
  configuredIssuer: () => Constants.expoConfig?.extra?.identityIssuer,
  purgeSnapshots: purgeHostSnapshots,
  // Lazy: device trust and transport import this module.
  pairedHosts: async () => (await import('../deviceTrust')).loadHosts(),
  hostRequest: (hostId) => async (path, init) =>
    (await import('../apiTransport')).apiTransportForHost(hostId)(path, init),
});

export const {
  accountTrust,
  accountGrants,
  accountGeneration,
  accountLinkNotice,
  pausedGrants,
  createAccountClient,
  configuredIdentityIssuer,
  grantGlobalSettings,
  identityCookie,
  identityToken,
  loadLocalAccount,
  signedInAccount,
  receiveGrantPause,
  renewGrantsOnOpen,
  selectedIdentityIssuer,
  selectIdentityIssuer,
} = account;

/** Hosted Po Cloud: email-code sign-in and one team per device, apart from any self-hosted identity home. */
export const hostedAccount = createHostedAccount({
  secureStore: SecureStore,
  fetch: fetchNative,
  purgeSnapshots: purgeHostSnapshots,
});

/** The session cookie a cloud host is admitted with: hosted Po Cloud's own, or the identity home's. */
export function cloudCookie(host: Pick<CloudHostRecord, 'hosted' | 'person'>): Promise<string | undefined> {
  return host.hosted ? hostedAccount.cookie(host.person.issuer) : identityCookie(host.person.issuer);
}

/** This phone's hosted Po Cloud team over its own session cookie, or undefined when it is in none. */
export async function hostedTeam(): Promise<{ issuer: string; name: string; client: TeamClient } | undefined> {
  const bootstrap = await hostedAccount.discover(await selectedIdentityIssuer());
  const session = bootstrap?.session;
  const cookie = bootstrap && session?.org ? await hostedAccount.cookie(bootstrap.issuer) : undefined;
  if (!bootstrap || !session?.org || !cookie) return undefined;
  return {
    issuer: bootstrap.issuer,
    name: session.orgName ?? 'Team',
    client: createTeamClient(
      teamRequestOver((input, init) => fetchNative(input, init), bootstrap.issuer, { cookie, origin: APP_ORIGIN }),
    ),
  };
}

/** Pending owner invitation, kept in memory across sign-in. Never follow a link to a new issuer. */
export async function hostedInvitation(link: string) {
  const issuer = await selectedIdentityIssuer();
  // Our registered app scheme carries the complete HTTPS destination, never a bare id.
  if (link.startsWith('po://invitation?url=')) {
    try {
      link = decodeURIComponent(link.slice('po://invitation?url='.length));
    } catch {
      return;
    }
  }
  if (!link.startsWith(issuer + '/api/owner/invitations/')) return;
  const id = link.slice((issuer + '/api/owner/invitations/').length);
  if (!/^[a-zA-Z0-9_-]{1,128}$/u.test(id)) return;
  const base = issuer + '/api/auth/organization/';
  let revision = 0;
  let submitted = false;
  return {
    issuer,
    async preview() {
      if (submitted) return { status: 'used' } as const;
      const attempt = ++revision;
      const current = await hostedAccount.discover(issuer);
      const session = current?.session;
      if (!session || current.issuer !== issuer) return { status: 'sign-in' } as const;
      const cookie = await hostedAccount.cookie(issuer);
      if (!cookie) return { status: 'sign-in' } as const;
      const headers = { cookie, 'x-po-csrf': '1' };
      const response = await fetchNative(base + 'get-invitation?id=' + id, { headers, redirect: 'error' });
      if (response.status === 403) return { status: 'switch-account' } as const;
      if (response.status === 401) return { status: 'sign-in' } as const;
      if (!response.ok) return { status: response.status >= 500 ? 'unavailable' : 'expired' } as const;
      const data: unknown = await response.json();
      if (
        !data ||
        typeof data !== 'object' ||
        !('organizationName' in data) ||
        typeof data.organizationName !== 'string' ||
        !('role' in data) ||
        typeof data.role !== 'string' ||
        !('email' in data) ||
        typeof data.email !== 'string'
      )
        return { status: 'unavailable' } as const;
      if (data.email.toLowerCase() !== session.email.toLowerCase()) return { status: 'switch-account' } as const;
      if (
        ('id' in data && data.id !== id) ||
        ('status' in data && data.status !== 'pending') ||
        ('expiresAt' in data && !(typeof data.expiresAt === 'string' && Date.parse(data.expiresAt) > Date.now()))
      )
        return { status: 'expired' } as const;
      return {
        status: 'pending',
        team: data.organizationName,
        role: data.role,
        email: data.email,
        async answer(choice: 'accept' | 'decline') {
          if (
            submitted ||
            attempt !== revision ||
            (await selectedIdentityIssuer()) !== issuer ||
            (await hostedAccount.cookie(issuer)) !== cookie ||
            submitted ||
            attempt !== revision
          )
            return 'stale';
          // Fence double taps and lost responses. Only a new explicit preview can ever authorize another write.
          submitted = true;
          const result = await fetchNative(base + (choice === 'accept' ? 'accept-invitation' : 'reject-invitation'), {
            method: 'POST',
            redirect: 'error',
            headers: { ...headers, 'content-type': 'application/json' },
            body: JSON.stringify({ invitationId: id }),
          });
          return result.ok ? 'done' : 'unavailable';
        },
      } as const;
    },
  };
}
