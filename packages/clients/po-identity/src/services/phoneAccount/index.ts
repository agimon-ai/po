import type {
  DeviceRecoveryRotation,
  FederationDeletionReceipt,
  FederationWorkPaused,
  IdentityDeviceStatus,
  IdentityProviders,
} from '@agimon-ai/po-core/native';
import { clientMetadata } from '@agimon-ai/po-web-security/browser';
import { expoClient } from '@better-auth/expo/client';
import { Store } from '@tanstack/store';
import { createAuthClient } from 'better-auth/client';
import { emailOTPClient } from 'better-auth/client/plugins';

import { createAccountGrants, type SavedGrant } from '../accountGrants';
import {
  createAccountTrust,
  identityIssuer,
  issuerNamespace,
  type AccountRecord,
  type AccountStorage,
} from '../accountTrust';
import { createIssuerSelection } from '../issuerSelection';
import type { PhoneAccountHost, PhoneSecureStore } from './type';

const SELECTION_KEY = 'po.account.selected-issuer';
/** Better Auth Expo storage chunks a large value as `<key>.<i>` or `<key>.<slot>.<i>` (slots 0 and 1). */
const SESSION_CHUNK_SLOTS = ['', '0.', '1.'] as const;

/** Clears a Better Auth Expo session stored under `namespace` without asking its server. */
export async function clearExpoSession(store: PhoneSecureStore, namespace: string): Promise<void> {
  for (const base of [`${namespace}_cookie`, `${namespace}_session_data`]) {
    // Same default SecureStore options Better Auth writes with.
    for (const slot of SESSION_CHUNK_SLOTS)
      for (let index = 0; (await store.getItemAsync(`${base}.${slot}${index}`)) !== null; index++)
        await store.deleteItemAsync(`${base}.${slot}${index}`);
    await store.deleteItemAsync(base);
  }
}

/**
 * The phone's whole account: Better Auth client, issuer-isolated secure storage, device trust,
 * grants and the selected identity home. The app binds platform capabilities once and never
 * builds an auth client itself.
 */
export function createPhoneAccount(host: PhoneAccountHost) {
  const store = host.secureStore;
  const options = { keychainAccessible: store.WHEN_UNLOCKED_THIS_DEVICE_ONLY };
  const keyOf = async (issuer: string) => `${await issuerNamespace(issuer)}.record`;
  const storage: AccountStorage = {
    async read(issuer) {
      const text = await store.getItemAsync(await keyOf(issuer), options);
      if (!text) return undefined;
      const record: AccountRecord = JSON.parse(text);
      if (
        record.issuer !== identityIssuer(issuer) ||
        typeof record.subject !== 'string' ||
        typeof record.alias !== 'string' ||
        typeof record.publicKey !== 'string' ||
        typeof record.deviceId !== 'string'
      )
        throw new Error('The saved account identity is invalid.');
      return record;
    },
    async write(record) {
      await store.setItemAsync(await keyOf(record.issuer), JSON.stringify(record), options);
    },
    async remove(issuer) {
      await store.deleteItemAsync(await keyOf(issuer), options);
    },
  };
  const accountTrust = createAccountTrust(host.keys, storage);
  type Client = Awaited<ReturnType<typeof createAccountClient>>;
  const accountGeneration = new Store(0);
  const accountLinkNotice = new Store<string | undefined>(undefined);
  const pausedGrants = new Store<SavedGrant[]>([]);

  /** Envelopes and account metadata are isolated by issuer, never stored with host pairing keys. */
  const accountGrants = createAccountGrants({
    storage: {
      async read(issuer) {
        const text = await store.getItemAsync(`${await issuerNamespace(issuer)}.grants`, options);
        return text ? (JSON.parse(text) as SavedGrant[]) : [];
      },
      async write(issuer, grants) {
        await store.setItemAsync(`${await issuerNamespace(issuer)}.grants`, JSON.stringify(grants), options);
      },
    },
    async account(issuer) {
      const auth = await createAccountClient(issuer);
      const user = await auth.session();
      const saved = await storage.read(issuer);
      if (!saved || !user || user.id !== saved.subject) throw new Error('Sign in before renewing shared work.');
      const record = await accountTrust.hydrate(issuer, await auth.request<IdentityDeviceStatus>('/devices'));
      if (!record?.trust) throw new Error('Approve this phone before renewing shared work.');
      return record;
    },
    sign: (record, payload) => accountTrust.grant(record, payload),
    now: Date.now,
    deliver: async (workId, envelope) => {
      if (workId === 'settings.global.read') await deliverGlobalSettingsGrant(envelope);
    },
  });

  async function deliverGlobalSettingsGrant(envelope: SavedGrant['envelope']): Promise<void> {
    const g = envelope.payload;
    // A team host is someone else's computer, so its pairing is tied to no account on this phone. It takes only
    // the grant that names it both ways.
    const hosts = (await host.pairedHosts()).filter((entry) => entry.federationHostId === g.callingHostId);
    const paired =
      hosts.find((entry) => entry.person?.issuer === g.issuer && entry.person.subject === g.subject) ??
      (g.targetHostId === g.callingHostId ? hosts.find((entry) => !entry.person) : undefined);
    if (!paired) throw new Error('Connect to the computer to share these settings.');
    const auth = await createAccountClient(g.issuer);
    const record = await accountTrust.hydrate(g.issuer, await auth.request('/devices'));
    if (!record || record.subject !== g.subject) throw new Error('Sign in to the settings owner account.');
    const token = await identityToken(auth, record, g.networkId);
    const path = '/api/network/settings-consent';
    const body = JSON.stringify(envelope);
    const proof = await accountTrust.request(record, token, {
      destinationHostId: g.callingHostId,
      networkId: g.networkId,
      workspaceId: '',
      method: 'POST',
      canonicalTarget: path,
      body,
    });
    const response = await host.hostRequest(paired.id)(path, {
      method: 'POST',
      body,
      headers: {
        'content-type': 'application/json',
        'x-po-identity-token': token,
        'x-po-federation-envelope': JSON.stringify(proof),
      },
    });
    if (!response.ok) throw new Error('Settings saved, but this computer could not receive permission.');
  }

  /**
   * Call after the person explicitly saves Global settings. Hands the grant to each computer of theirs in that
   * network, and to the host of that team when they are paired with it. Pairing remains required for delivery.
   */
  async function grantGlobalSettings(issuer: string, org: string): Promise<void> {
    const auth = await createAccountClient(issuer);
    const user = await auth.session();
    const record = await loadLocalAccount(issuer);
    if (!user || !record || user.id !== record.subject) throw new Error('Sign in before sharing settings.');
    // A team is not a network of computers, so it may have no roster to read.
    const roster = await auth
      .request<{
        payload: { hosts: { payload: { hostId: string; endpoints: string[]; enrollmentGeneration?: number } }[] };
      }>(`/api/networks/${encodeURIComponent(org)}/roster`)
      .catch(() => undefined);
    const targetEntry = roster?.payload.hosts.find(({ payload }) =>
      payload.endpoints.some(
        (endpoint) => URL.canParse(endpoint) && new URL(endpoint).origin === new URL(issuer).origin,
      ),
    )?.payload;
    const failures: unknown[] = [];
    for (const paired of await host.pairedHosts()) {
      const own = paired.person?.issuer === issuer && paired.person.subject === record.subject;
      // Someone else's computer may still host a team this person is on: only then does it get a grant.
      if ((paired.person && !own) || !paired.federationHostId) continue;
      try {
        const response = await host.hostRequest(paired.id)('/api/compositions');
        if (!response.ok) throw new Error('Computer unavailable');
        const { network } = (await response.json()) as {
          network?: { hostId: string; networkId: string; enrollmentGeneration?: number; team?: string };
        };
        if (network?.hostId !== paired.federationHostId) continue;
        // A team's settings are kept by the sign-in server its host runs, so that grant names the host both ways.
        const hosted = network.networkId !== org && network.team === org;
        const target = hosted
          ? { hostId: paired.federationHostId, enrollmentGeneration: network.enrollmentGeneration }
          : { hostId: targetEntry?.hostId ?? 'po-cloud', enrollmentGeneration: targetEntry?.enrollmentGeneration };
        if (!hosted && (!own || network.networkId !== org || target.hostId === paired.federationHostId)) continue;
        await accountGrants.start(issuer, 'settings.global.read', {
          networkId: org,
          workspaceId: 'account',
          callingHostId: paired.federationHostId,
          targetHostId: target.hostId,
          ...(network.enrollmentGeneration === undefined
            ? {}
            : { callingEnrollmentGeneration: network.enrollmentGeneration }),
          ...(target.enrollmentGeneration === undefined
            ? {}
            : { targetEnrollmentGeneration: target.enrollmentGeneration }),
          operations: ['settings.global.read'],
          constraints: {},
        });
      } catch (error) {
        failures.push(error);
      }
    }
    if (failures.length) throw new Error('Settings saved. Connect to your computers and save again to share them.');
  }

  /** Called only with the reporting host's authenticated connection identity. */
  async function receiveGrantPause(event: FederationWorkPaused, callingHostId: string): Promise<void> {
    const issuer = await selectedIdentityIssuer();
    const saved = await accountGrants.notice(issuer, event, callingHostId);
    if (saved)
      pausedGrants.setState((current) => [
        ...current.filter((item) => item.envelope.payload.grantId !== event.grantId),
        saved,
      ]);
  }

  async function renewGrantsOnOpen(): Promise<void> {
    const issuer = await selectedIdentityIssuer();
    // Accounts remain optional. No network request when no saved grants need renewal.
    await accountGrants.onAppOpen(issuer);
  }

  const loadLocalAccount = (issuer: string): Promise<AccountRecord | undefined> => storage.read(issuer);

  /**
   * The account this phone is signed in to at an issuer, when its session and saved identity agree (and
   * belong to `subject` when given). `record` is the hydrated device identity, absent until approved.
   * Undefined means signed out, so each caller phrases its own refusal.
   */
  async function signedInAccount(
    issuer: string,
    subject?: string,
  ): Promise<{ auth: Client; record?: AccountRecord } | undefined> {
    const auth = await createAccountClient(issuer);
    const user = await auth.session();
    const local = await loadLocalAccount(issuer);
    if (!local || !user || user.id !== local.subject || (subject !== undefined && user.id !== subject))
      return undefined;
    return {
      auth,
      record: await accountTrust.hydrate(local.issuer, await auth.request<IdentityDeviceStatus>('/devices')),
    };
  }

  /** A short-lived identity token for one network, minted with this phone's device proof. */
  async function identityToken(auth: Client, record: AccountRecord, networkId: string): Promise<string> {
    const minted = await auth.request<unknown>(
      '/identity-token',
      await accountTrust.proof(record, 'mint', { org: networkId }),
    );
    const token = minted && typeof minted === 'object' && 'token' in minted ? minted.token : (minted as unknown);
    if (typeof token !== 'string' || !token) throw new Error('The identity home did not return a token.');
    return token;
  }

  function configuredIdentityIssuer(): string {
    const value = host.configuredIssuer();
    if (typeof value !== 'string' || !value) throw new Error('This build has no identity home configured.');
    return identityIssuer(value);
  }

  const selection = createIssuerSelection({
    read: async () => (await store.getItemAsync(SELECTION_KEY, options)) ?? undefined,
    write: (issuer) => store.setItemAsync(SELECTION_KEY, issuer, options),
    defaultIssuer: configuredIdentityIssuer,
    async reset(issuer) {
      host.purgeSnapshots();
      // Remote sign-out is best effort: an unreachable identity home must never trap the person on it.
      await (await createAccountClient(issuer)).signOut().catch(() => undefined);
      await clearExpoSession(store, await issuerNamespace(issuer));
      await storage.remove(issuer);
      await accountGrants.clear(issuer);
      pausedGrants.setState(() => []);
      accountLinkNotice.setState(() => undefined);
    },
  });
  const selectedIdentityIssuer = selection.selected;
  const selectIdentityIssuer = async (issuer: string) => {
    host.purgeSnapshots();
    try {
      return await selection.select(issuer);
    } finally {
      // Announced only once the new issuer is stored, so whoever re-reads it on the change sees the new one.
      accountGeneration.setState((value) => value + 1);
    }
  };

  /** Exactly one Better Auth Expo browser session, with issuer-isolated cookie storage. */
  async function createAccountClient(value: string) {
    const issuer = identityIssuer(value);
    host.completeAuthSession();
    const client = createAuthClient({
      baseURL: issuer,
      fetchOptions: {
        customFetchImpl: async (input, init) => {
          const target = new URL(typeof input === 'string' ? input : input instanceof URL ? input.href : input.url);
          if (target.origin !== issuer || !target.pathname.startsWith('/api/'))
            throw new Error('Expected an identity home API request.');
          const headers = new Headers(init?.headers ?? (input instanceof Request ? input.headers : undefined));
          const metadata = clientMetadata();
          if (metadata) headers.set('x-po-client-metadata', metadata);
          else headers.delete('x-po-client-metadata');
          return host.fetch(input, { ...init, headers, redirect: 'error' });
        },
      },
      plugins: [
        emailOTPClient(),
        expoClient({
          scheme: 'po',
          storagePrefix: await issuerNamespace(issuer),
          storage: store,
          disableCache: true,
        }),
      ],
    });
    async function request<T>(path: string, body?: object): Promise<T> {
      const headers = body && path.startsWith('/api/networks/') ? { origin: 'po://', 'x-po-csrf': '1' } : undefined;
      const result = await client.$fetch<T>(
        path.startsWith('/api/') ? `${issuer}${path}` : path,
        body ? { method: 'POST', body, ...(headers ? { headers } : {}) } : { method: 'GET' },
      );
      if (result.error) throw new Error(result.error.message ?? 'Your identity home could not complete this request.');
      return result.data as T;
    }
    return {
      issuer,
      request,
      /** Issuer mutations use the same selected-issuer cookie transport, never host pairing credentials. */
      async put<T>(path: string, body: object | string): Promise<T> {
        const result = await client.$fetch<T>(`${issuer}${path}`, {
          method: 'PUT',
          body,
          headers: {
            origin: 'po://',
            'x-po-csrf': '1',
            'content-type': typeof body === 'string' ? 'text/yaml' : 'application/json',
          },
        });
        if (result.error) throw new Error(result.error.message ?? 'Your identity home could not save this change.');
        return result.data as T;
      },
      async providers(): Promise<IdentityProviders> {
        const result = await request<unknown>('/providers');
        if (
          !result ||
          typeof result !== 'object' ||
          !('providers' in result) ||
          !Array.isArray(result.providers) ||
          !result.providers.every((provider: unknown) => typeof provider === 'string') ||
          !('emailOtp' in result) ||
          typeof result.emailOtp !== 'boolean'
        )
          throw new Error('This identity home returned invalid sign-in methods.');
        // An identity home from before the bootstrap, or one that cannot be read, is taken to run Po Cloud as before.
        const bootstrap = await request<{ cloud?: unknown } | null>('/api/auth/bootstrap').catch(() => null);
        return { providers: result.providers, emailOtp: result.emailOtp, cloud: bootstrap?.cloud !== false };
      },
      async rejectDevice(record: AccountRecord, code: string, targetDeviceId: string) {
        return request('/devices/approval/reject', {
          code,
          proof: await accountTrust.proof(record, 'approval-reject', { targetDeviceId }),
        });
      },
      async rotateRecovery(record: AccountRecord) {
        return request<DeviceRecoveryRotation>('/devices/recovery/rotate', {
          proof: await accountTrust.proof(record, 'rotate-recovery-code'),
        });
      },
      /** The identity session cookie Po Cloud admits, or undefined when signed out on this phone. */
      async cookie(): Promise<string | undefined> {
        return (await client.getCookie()) || undefined;
      },
      /** Ensures the person's personal org and its first cloud workspace. */
      async personalOrg(): Promise<{ organizationId: string; workspaceId: string }> {
        // A cookie-bearing POST names the app scheme as its origin; the identity home admits only that or itself.
        const result = await client.$fetch<unknown>('/personal-org', {
          method: 'POST',
          body: { trigger: 'cloud-workspace' },
          headers: { origin: 'po://' },
        });
        if (result.error) throw new Error(result.error.message ?? 'Po Cloud could not be set up. Try again.');
        const data = result.data;
        if (
          !data ||
          typeof data !== 'object' ||
          !('organizationId' in data) ||
          typeof data.organizationId !== 'string' ||
          !('workspaceId' in data) ||
          typeof data.workspaceId !== 'string'
        )
          throw new Error('Your identity home returned an invalid Po Cloud organization.');
        return { organizationId: data.organizationId, workspaceId: data.workspaceId };
      },
      async session() {
        const result = await client.getSession();
        if (result.error) throw new Error(result.error.message ?? 'Could not check your account session.');
        return result.data?.user;
      },
      async sendEmail(email: string) {
        const result = await client.emailOtp.sendVerificationOtp({ email, type: 'sign-in' });
        if (result.error) throw new Error(result.error.message ?? 'Could not send the email code.');
      },
      async verifyEmail(email: string, otp: string) {
        const result = await client.signIn.emailOtp({ email, otp });
        if (result.error) throw new Error(result.error.message ?? 'That email code could not be verified.');
      },
      async social(method: 'Apple' | 'Google' | 'Microsoft' | 'GitHub') {
        if (method === 'Apple') {
          const nonce = crypto.randomUUID();
          const credential = await host.appleCredential(nonce);
          if (!credential) throw new Error('Apple sign-in is unavailable on this device. Choose another method.');
          if (!credential.identityToken || !credential.authorizationCode)
            throw new Error('Apple did not provide the credentials needed for account recovery and deletion.');
          await request('/sign-in/social', {
            provider: 'apple',
            idToken: { token: credential.identityToken, nonce },
            authorizationCode: credential.authorizationCode,
          });
        } else {
          const provider = { Google: 'google', Microsoft: 'microsoft', GitHub: 'github' }[method];
          const result = await client.signIn.social({ provider, callbackURL: 'po://auth/callback' });
          if (result.error) throw new Error(result.error.message ?? 'Sign-in did not finish. You can try again.');
        }
      },
      async revokeDevice(record: AccountRecord, targetDeviceId: string) {
        if (record.issuer !== issuer || targetDeviceId === record.deviceId)
          throw new Error('Use another trusted device for this identity home to revoke this phone.');
        return request('/devices/revoke', await accountTrust.proof(record, 'revoke', { targetDeviceId }));
      },
      async signOut() {
        host.purgeSnapshots();
        const result = await client.signOut();
        if (result.error) throw new Error(result.error.message ?? 'Could not sign out of this identity home.');
      },
      async deleteAccount() {
        host.purgeSnapshots();
        const receipt = await request<FederationDeletionReceipt | undefined>('/delete-account', {});
        await storage.remove(issuer);
        await accountGrants.clear(issuer);
        pausedGrants.setState(() => []);
        accountGeneration.setState((value) => value + 1);
        return receipt;
      },
    };
  }

  /** Po Cloud requests carry the selected identity home's session cookie, never a pairing key. */
  async function identityCookie(issuer: string): Promise<string | undefined> {
    return (await createAccountClient(issuer)).cookie();
  }

  return {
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
  };
}

export type PhoneAccount = ReturnType<typeof createPhoneAccount>;
export type AccountClient = Awaited<ReturnType<PhoneAccount['createAccountClient']>>;
