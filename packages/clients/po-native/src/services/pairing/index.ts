import { t } from '@agimon-ai/po-core/native';
import type { AccountRecord } from '@agimon-ai/po-identity/account';
import {
  NATIVE_PAIRING_LINK_PREFIX,
  TAILCAT_ORIGIN,
  COMMITMENT_CAPABILITY_PARAM,
  PAIRING_REQUEST_TTL_MS,
  clientCommitment,
  comparisonCode,
} from '@agimon-ai/po-remote/remoteContract';
import { createSealedTransport, SEALED_HTTP_REPLAY_WINDOW } from '@agimon-ai/po-web-security/browser';
import { Effect } from 'effect';

import { TAILCAT_ADDRESS, validTailcatIdentity } from '../../../modules/po-tailcat';
import { createRemoteHttp, type RemoteHttp, createSealedHttp } from '../../adapters/remoteHttp';
import {
  associateHostAccount,
  assertBiometricsAvailable,
  prepareRegistrationKeys,
  retainSession,
  reconnect,
  register,
} from '../deviceTrust';
import { nativeLogger } from '../nativeLogger';
import { PRIVATE_RELAY_CAPABILITY, PRIVATE_RELAY_ROUTE } from '../relayTransport/route';

export type ChannelScope = 'session' | 'protocol' | 'http';
export type Channels = Record<ChannelScope, ReturnType<typeof createSealedTransport>>;

/**
 * Generates fresh client keys for all three scoped channels against one host tunnel key. Pairing then
 * binds each key through the channel route; a trusted-device reconnect signs all three instead.
 */
export async function establishChannels(_http: RemoteHttp, hostPublicKey: string, httpOnly = false) {
  const channels: Channels = {
    session: createSealedTransport(),
    protocol: createSealedTransport(),
    http: createSealedTransport({ replayWindow: SEALED_HTTP_REPLAY_WINDOW }),
  };
  try {
    const keys = {} as Record<ChannelScope, string>;
    for (const scope of ['session', 'protocol', 'http'] as const) {
      if (httpOnly && scope !== 'http') continue;
      const clientPublicKey = await channels[scope].connect(hostPublicKey);
      if (!clientPublicKey)
        throw new Error(
          t('native.pairing.channelFailed', 'The {scope} sealed channel could not be established.', { scope }),
        );
      keys[scope] = clientPublicKey;
    }
    return { channels, keys };
  } catch (error) {
    for (const channel of Object.values(channels)) channel.reset();
    throw error;
  }
}

export function parsePairingUrl(scanned: string) {
  const text = scanned.trim();
  // The app link QR wraps the HTTPS one; every check below runs on the inner URL.
  let url: URL;
  try {
    const inner = text.startsWith(NATIVE_PAIRING_LINK_PREFIX)
      ? decodeURIComponent(text.slice(NATIVE_PAIRING_LINK_PREFIX.length))
      : text;
    if (!/^https:\/\//iu.test(inner)) throw new Error();
    url = new URL(inner);
  } catch {
    // URL parser errors can contain the full secret.
    throw new Error(t('native.pairing.notPoQr', 'Expected a Po HTTPS pairing QR.'));
  }
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/pair' || url.search) {
    throw new Error(t('native.pairing.notPoQr', 'Expected a Po HTTPS pairing QR.'));
  }
  const params = new URLSearchParams(url.hash.slice(1));
  for (const key of ['c', 'k', 's', 'r']) {
    if (params.getAll(key).length !== 1)
      throw new Error(t('native.pairing.qrFieldCount', 'Pairing QR must contain exactly one {key}.', { key }));
  }
  const code = params.get('c') ?? '';
  const hostPublicKey = params.get('k') ?? '';
  const signer = params.get('s') ?? '';
  const revisionText = params.get('r') ?? '';
  const revision = Number(revisionText);
  if (
    !/^[A-Za-z0-9_-]{1,512}$/u.test(code) ||
    !/^[A-Za-z0-9_-]{87}$/u.test(hostPublicKey) ||
    !/^[A-Za-z0-9_-]{80,512}$/u.test(signer) ||
    !/^\d+$/u.test(revisionText) ||
    !Number.isSafeInteger(revision) ||
    revision < 1
  ) {
    throw new Error(t('native.pairing.invalidQr', 'Pairing QR has invalid code, channel key or signing trust.'));
  }
  const cc = params.getAll(COMMITMENT_CAPABILITY_PARAM);
  if (cc.length > 1 || (cc.length && cc[0] !== '1'))
    throw new Error(t('native.pairing.notPoQr', 'Expected a Po HTTPS pairing QR.'));
  const pins = params.getAll('p');
  if (pins.length > 1 || (pins.length === 1 && !/^[A-Za-z0-9_-]{43}$/u.test(pins[0]!))) {
    throw new Error(t('native.pairing.invalidTlsPin', 'Pairing QR has an invalid TLS certificate pin.'));
  }
  const relays = params.getAll('relay');
  const capabilities = params.getAll('cap');
  if (relays.length > 1 || capabilities.length > 1 || relays.length !== capabilities.length) {
    throw new Error(t('native.pairing.invalidRelay', 'Pairing QR has an invalid private relay address.'));
  }
  if (relays.length === 1) {
    if (pins.length > 0)
      throw new Error(
        t('native.pairing.conflictingRoutes', 'Pairing QR cannot name both a LAN pin and a private relay.'),
      );
    if (!PRIVATE_RELAY_ROUTE.test(relays[0]!) || !PRIVATE_RELAY_CAPABILITY.test(capabilities[0]!)) {
      throw new Error(t('native.pairing.invalidRelay', 'Pairing QR has an invalid private relay address.'));
    }
  }
  const tailcat = parseTailcatRoute(params, url.origin);
  if (tailcat && (pins.length > 0 || relays.length > 0))
    throw new Error(
      t('native.pairing.conflictingTailcat', 'Pairing QR cannot name Tailcat together with a LAN pin or a relay.'),
    );
  return {
    ...(cc.length ? { committed: true } : {}),
    origin: url.origin,
    code,
    hostPublicKey,
    trust: { publicKey: signer, revision },
    ...(pins.length === 1 ? { tlsCertificateSha256: pins[0]! } : {}),
    ...(relays.length === 1 ? { relay: { route: relays[0]!, capability: capabilities[0]! } } : {}),
    ...(tailcat ? { tailcat } : {}),
  };
}

/** `tc` is the host's secret Tailcat address; `tk` the short-lived key bundle that may knock until pairing ends. */
function parseTailcatRoute(params: URLSearchParams, origin: string) {
  const addresses = params.getAll('tc');
  const keys = params.getAll('tk');
  if (addresses.length === 0 && keys.length === 0 && origin !== TAILCAT_ORIGIN) return undefined;
  if (
    origin !== TAILCAT_ORIGIN ||
    addresses.length !== 1 ||
    keys.length !== 1 ||
    !TAILCAT_ADDRESS.test(addresses[0]!) ||
    !validTailcatIdentity(keys[0]!)
  )
    throw new Error(t('native.pairing.invalidTailcat', 'Pairing QR has an invalid Tailcat address.'));
  return { address: addresses[0]!, pairingIdentity: keys[0]! };
}

export type PairingPhase = 'claiming' | 'waiting' | 'connectivity_uncertain' | 'redemption_lost' | 'finishing';
export interface PairingOptions {
  progress?: (phase: PairingPhase, code?: string) => void;
  onForeground?: (wake: () => void) => () => void;
  switchTransport?: (hostId: string) => Promise<typeof fetch>;
}

function waitForPoll(signal?: AbortSignal, onForeground?: PairingOptions['onForeground']) {
  return Effect.runPromise(
    Effect.callback<void>((resume) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', wake);
        unsubscribe?.();
      };
      const wake = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resume(Effect.void);
      };
      const timer = setTimeout(wake, 1000);
      const unsubscribe = onForeground?.(wake);
      signal?.addEventListener('abort', wake, { once: true });
      if (signal?.aborted) wake();
      return Effect.sync(cleanup);
    }),
  );
}

export async function pairDevice(
  scanned: string,
  fetcher: typeof fetch,
  signal?: AbortSignal,
  options: PairingOptions = {},
) {
  const invitation = parsePairingUrl(scanned);
  // S15: refuse before claiming, so a phone without biometrics never takes a host approval.
  assertBiometricsAvailable();
  // Cancel reaches every request until registration starts. From there the pairing finishes, so the
  // host never keeps a trusted device whose keys this phone dropped. The retained HTTP outlives it.
  let cancellable = true;
  const boundedFetch: typeof fetch = (input, init) => {
    if (!cancellable || !signal) return fetcher(input, init);
    signal.throwIfAborted();
    return fetcher(input, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
  };
  let http = createRemoteHttp(invitation.origin, boundedFetch, invitation.relay !== undefined);
  let channels: Channels | undefined;
  signal?.throwIfAborted();
  options.progress?.('claiming');
  const prepared = await prepareRegistrationKeys();
  signal?.addEventListener('abort', prepared.dispose, { once: true });
  try {
    let commitment: string | undefined;
    let hash: ((text: string) => string) | undefined;
    if (invitation.committed) {
      const { createHash } = await import('react-native-quick-crypto');
      hash = (text) =>
        createHash('sha256')
          .update(text)
          .digest('base64')
          .replaceAll('+', '-')
          .replaceAll('/', '_')
          .replace(/=+$/u, '');
      commitment = clientCommitment(prepared.publicKey, hash);
    }
    signal?.throwIfAborted();
    const claimed = await http.direct('/api/remote/pair', {
      code: invitation.code,
      ...(commitment ? { clientCommitment: commitment } : {}),
    });
    const claim: unknown = await claimed.json();
    // One live code per host, valid 120s: a 410 means the scanned code expired or was replaced.
    if (claimed.status === 410)
      throw new Error(
        t(
          'native.pairing.codeExpired',
          'This code expired or was replaced. Show a new code on your computer and scan again.',
        ),
      );
    if (
      !claimed.ok ||
      typeof claim !== 'object' ||
      claim === null ||
      !('requestId' in claim) ||
      typeof claim.requestId !== 'string' ||
      !claim.requestId
    ) {
      const refused = t('native.pairing.refused', 'Pairing claim was refused.');
      // Keep the host's reason (such as the tunnel guard verdict) so the failure is diagnosable.
      const reason =
        !claimed.ok &&
        typeof claim === 'object' &&
        claim !== null &&
        'error' in claim &&
        typeof claim.error === 'string'
          ? claim.error.slice(0, 200)
          : '';
      throw new Error(reason ? `${refused} ${reason}` : refused);
    }
    signal?.throwIfAborted();
    const match =
      commitment && hash ? comparisonCode(invitation.hostPublicKey, claim.requestId, commitment, hash) : undefined;
    const deadline = Date.now() + PAIRING_REQUEST_TTL_MS;
    let uncertain = false;
    options.progress?.('waiting', match);
    for (;;) {
      // AbortSignal is a one-way latch, even when the native transport ignores abort.
      signal?.throwIfAborted();
      if (Date.now() >= deadline) throw new Error(t('native.pairing.expired', 'Pairing cancelled or expired.'));
      let response: Response;
      let status: unknown;
      try {
        const budget = Math.max(1, Math.min(deadline - Date.now(), 10_000));
        response = await http.direct(
          '/api/remote/pair/status?request=' + encodeURIComponent(claim.requestId),
          undefined,
          AbortSignal.timeout(budget),
        );
        status = await response.json();
      } catch (error) {
        signal?.throwIfAborted();
        if (uncertain) throw error;
        uncertain = true;
        options.progress?.('connectivity_uncertain', match);
        await waitForPoll(signal, options.onForeground);
        continue;
      }
      signal?.throwIfAborted();
      if (response.status === 404)
        throw new Error(
          t(
            'native.pairing.codeExpired',
            'This code expired or was replaced. Show a new code on your computer and scan again.',
          ),
        );
      if (status && typeof status === 'object' && 'status' in status && status.status === 'consumed') {
        options.progress?.('redemption_lost');
        throw new Error(
          t('native.pairing.redemptionLost', 'The connection dropped during approval. Show a new code and scan again.'),
        );
      }
      if (!response.ok || typeof status !== 'object' || status === null || !('status' in status)) {
        throw new Error(t('native.pairing.invalidApproval', 'Invalid host approval response.'));
      }
      if (status.status === 'pending') {
        if (uncertain) options.progress?.('waiting', match);
        uncertain = false;
        await waitForPoll(signal, options.onForeground);
        continue;
      }
      if (status.status === 'denied')
        throw new Error(t('native.pairing.denied', 'Pairing denied on your computer. Show a new code to try again.'));
      if (status.status !== 'approved')
        throw new Error(t('native.pairing.status', 'Pairing {status}.', { status: String(status.status) }));
      if (!('hostPublicKey' in status) || status.hostPublicKey !== invitation.hostPublicKey) {
        throw new Error(t('native.pairing.hostKeyMismatch', 'Approved host key does not match the QR.'));
      }
      if (
        !('bundleTrust' in status) ||
        typeof status.bundleTrust !== 'object' ||
        status.bundleTrust === null ||
        !('publicKey' in status.bundleTrust) ||
        status.bundleTrust.publicKey !== invitation.trust.publicKey
      ) {
        throw new Error(t('native.pairing.signerMismatch', 'Approved signer does not match the QR.'));
      }
      if (!http.cookie())
        throw new Error(
          t('native.pairing.cookieUnavailable', 'The native fetch implementation did not expose the device cookie.'),
        );
      // Approval plus a cookie is the irreversible boundary, before even the preliminary channel.
      signal?.removeEventListener('abort', prepared.dispose);
      cancellable = false;
      options.progress?.('finishing');
      const established = await establishChannels(http, invitation.hostPublicKey, invitation.committed);
      channels = established.channels;
      for (const [scope, clientPublicKey] of Object.entries(established.keys)) {
        if (!(await http.direct('/api/remote/channel', { scope, clientPublicKey })).ok) {
          throw new Error(
            t('native.pairing.channelFailed', 'The {scope} sealed channel could not be established.', { scope }),
          );
        }
      }
      const preliminary = channels;
      const commit = () =>
        register({
          http,
          channels: preliminary,
          prepared,
          committed: invitation.committed,
          hostPublicKey: invitation.hostPublicKey,
          trust: invitation.trust,
          tlsCertificateSha256: invitation.tlsCertificateSha256,
          relay: invitation.relay,
          ...(invitation.tailcat ? { tailcat: { address: invitation.tailcat.address } } : {}),
        });
      let signedHttp: ReturnType<typeof createSealedHttp> | undefined;
      let registration: Awaited<ReturnType<typeof commit>> | undefined;
      if (invitation.committed) {
        registration = await commit();
        preliminary.http.reset();
        http.clear();
        const { hostId, trustedDeviceId } = registration;
        const signed = await reconnect(invitation.origin, (await options.switchTransport?.(hostId)) ?? fetcher, {
          hostId,
          retain: false,
        });
        channels = signed.channels;
        http = signed.http;
        signedHttp = signed.sealed;
        const confirmation = await signedHttp({
          method: 'POST',
          target: '/api/remote/trusted-devices/confirm',
          headers: [['content-type', 'application/json']],
          body: JSON.stringify({ trustedDeviceId }),
        });
        if (!confirmation.ok) throw new Error('The computer could not confirm this phone.');
        retainSession(signed);
      }
      // Pairing is useful without an account. A linking failure must never discard it.
      let account: typeof import('../accountClient') | undefined;
      let linkedRecord: AccountRecord | undefined;
      try {
        account = await import('../accountClient');
        const issuer = await account.selectedIdentityIssuer();
        const record = await account.loadLocalAccount(issuer);
        if (record?.trust) {
          const federation = 'federationHost' in status ? status.federationHost : undefined;
          if (
            !federation ||
            typeof federation !== 'object' ||
            !('hostId' in federation) ||
            typeof federation.hostId !== 'string' ||
            !('hostPublicKey' in federation) ||
            typeof federation.hostPublicKey !== 'string'
          )
            throw new Error(
              t(
                'native.pairing.linkUnavailable',
                'Account linking is unavailable on this hub. Your paired connection still works.',
              ),
            );
          const sealed = signedHttp ?? createSealedHttp(http, channels.http);
          let grant = registration?.grant;
          if (!grant) {
            const stateResponse = await sealed({ method: 'GET', target: '/api/remote' });
            const state: unknown = await stateResponse.json();
            const remoteState = state && typeof state === 'object' && 'state' in state ? state.state : undefined;
            const devices =
              remoteState && typeof remoteState === 'object' && 'devices' in remoteState
                ? remoteState.devices
                : undefined;
            const self: unknown = Array.isArray(devices)
              ? devices.find(
                  (device: unknown) => device && typeof device === 'object' && 'self' in device && device.self === true,
                )
              : undefined;
            const pairingId = self && typeof self === 'object' && 'id' in self ? self.id : undefined;
            const createdAt = self && typeof self === 'object' && 'createdAt' in self ? self.createdAt : undefined;
            const pairedAt = typeof createdAt === 'string' ? Date.parse(createdAt) : NaN;
            if (!stateResponse.ok || typeof pairingId !== 'string' || !Number.isSafeInteger(pairedAt))
              throw new Error(t('native.pairing.scanToLink', 'Scan this hub’s QR once to link it to your account.'));
            grant = { pairingId, pairedAt };
          }
          const auth = await account.createAccountClient(issuer);
          const { claimPairedHub } = await import('@agimon-ai/po-identity/account');
          const keys = await import('../../../modules/po-device-key');
          const claimed = await claimPairedHub(
            {
              keys,
              now: Date.now,
              post: (path, body) => auth.request(path, body),
              async hub(path, body) {
                const result = await sealed({
                  method: body ? 'POST' : 'GET',
                  target: path,
                  headers: [['content-type', 'application/json']],
                  ...(body ? { body: JSON.stringify(body) } : {}),
                });
                if (!result.ok)
                  throw new Error(
                    t('native.pairing.scanToLink', 'Scan this hub’s QR once to link it to your account.'),
                  );
                return result.json();
              },
            },
            record,
            {
              hostId: federation.hostId,
              hostPublicKey: federation.hostPublicKey,
              origin: invitation.origin,
              ...('endpoints' in federation && Array.isArray(federation.endpoints)
                ? { endpoints: federation.endpoints.filter((url: unknown): url is string => typeof url === 'string') }
                : {}),
              ...('enrollmentGeneration' in federation &&
              typeof federation.enrollmentGeneration === 'number' &&
              Number.isSafeInteger(federation.enrollmentGeneration) &&
              federation.enrollmentGeneration > 0
                ? { enrollmentGeneration: federation.enrollmentGeneration }
                : {}),
            },
            grant,
          );
          // A teammate's pairing is not theirs to unlink, so it is not tied to the account on this phone.
          if (claimed) linkedRecord = record;
          account.accountLinkNotice.setState(() =>
            claimed
              ? t('native.pairing.linked', 'Your hub is linked to your account. Local data stays on the hub.')
              : t(
                  'native.pairing.joinedTeam',
                  'You joined this team’s host. Your sessions here are private until you share them.',
                ),
          );
        }
      } catch (error) {
        account?.accountLinkNotice.setState(() =>
          error instanceof Error
            ? error.message
            : t('native.pairing.pairedScan', 'Your hub is paired. Scan its QR to link your account.'),
        );
      }
      if (!registration) registration = await commit();
      const { trustedDeviceId } = registration;
      if (linkedRecord && account) {
        try {
          await associateHostAccount(registration.hostId, linkedRecord);
        } catch (error: unknown) {
          nativeLogger.warn(
            'Failed to associate host account after pairing:',
            error instanceof Error ? error.name : typeof error,
          );
          account.accountLinkNotice.setState(() =>
            t('native.pairing.pairedScan', 'Your hub is paired. Scan its QR to link your account.'),
          );
        }
      }
      return { origin: invitation.origin, http, channels, trust: invitation.trust, trustedDeviceId };
    }
  } catch (error) {
    for (const channel of Object.values(channels ?? {})) channel.reset();
    http.clear();
    throw error;
  } finally {
    signal?.removeEventListener('abort', prepared.dispose);
    prepared.dispose();
  }
}
