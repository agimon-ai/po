import type { AuthPairingIdentity, AuthPairingRequest } from '@agimon-ai/po-core';
import { Base64, Base64Url } from 'effect/encoding';
import type { Context, Hono, MiddlewareHandler } from 'hono';
import { bodyLimit } from 'hono/body-limit';
import { getCookie, setCookie } from 'hono/cookie';
import { HTTPException } from 'hono/http-exception';
import { timeout } from 'hono/timeout';

import {
  DEVICE_AUTH_AUTHENTICATE_BODY_BYTES,
  DEVICE_AUTH_CHALLENGE_BODY_BYTES,
  NATIVE_PUSH_BODY_BYTES,
  TRUSTED_DEVICE_REGISTER_BODY_BYTES,
} from '../../constants/remote';
import {
  PAIRING_ACCOUNT_ROUTE,
  PAIRING_CLAIM_ROUTE,
  PAIRING_PAGE_ROUTE,
  PAIRING_STATUS_QUERY,
  PAIRING_STATUS_ROUTE,
} from '../../constants/remoteContract';
import {
  DEVICE_AUTH_AUTHENTICATE_ROUTE,
  DEVICE_AUTH_CHALLENGE_ROUTE,
  DEVICE_COOKIE,
  NATIVE_PUSH_ROUTE,
  LIVE_ACTIVITY_ROUTE,
  PASSKEY_AUTH_BEGIN_ROUTE,
  PASSKEY_AUTH_FINISH_ROUTE,
  PASSKEY_REGISTER_BEGIN_ROUTE,
  PASSKEY_REGISTER_FINISH_ROUTE,
  REMOTE_API_ROUTE,
  REMOTE_CHANNEL_ROUTE,
  TRUSTED_DEVICES_ROUTE,
} from '../../constants/remoteContract';
import type { RemoteChannelScope } from '../../types/remoteContract';
import { sanitizeEdgeIp, sanitizeUserAgent } from '../deviceSessions';
import { pairingPageHeaders, pairingPageHtml } from '../pairingPage';
import type { RemoteAccess } from '../remoteAccess';
import { isTailscaleServeHostname } from '../remoteAccessSettings';
import type { GuardListener } from '../remoteGuardPolicy';
import { type RemoteTimer, standaloneTimer } from '../remoteJobs';
import { isStepUpAction } from '../webauthnPolicy';

const NONCE_BYTES = 16;
const BAD_REQUEST = 400;
const FORBIDDEN = 403;
const NOT_FOUND = 404;
const CONFLICT = 409;
const GONE = 410;
const TOO_MANY = 429;
const BAD_GATEWAY = 502;
const UNAUTHORIZED = 401;
const ACCEPTED = 202;
const CREATED = 201;
const SERVICE_UNAVAILABLE = 503;
/** Trusted Cloudflare client address, used for display and public abuse throttling only. */
const EDGE_IP_HEADER = 'cf-connecting-ip';
const PAYLOAD_TOO_LARGE = 413;
const REQUEST_TIMEOUT = 408;
const PUBLIC_REQUEST_CONCURRENCY = 8;
const PUBLIC_REQUEST_TIMEOUT_MS = 5000;
const PAIRING_BODY_BYTES = 2 * 1024;
const CHANNEL_BODY_BYTES = 4 * 1024;
const PASSKEY_BEGIN_BODY_BYTES = 256;
const PASSKEY_FINISH_BODY_BYTES = 64 * 1024;
const CEREMONY_CALLER_COOKIE = 'po_ceremony_caller';
const CEREMONY_CALLER_TOKEN = /^[A-Za-z0-9_-]{22}$/u;
const CEREMONY_CALLER_MAX_AGE_SECONDS = 10 * 60;
const PUBLIC_BEGIN_LIMIT = 10;
const PUBLIC_BEGIN_WINDOW_MS = 60_000;
const PUBLIC_BEGIN_SOURCE_LIMIT = 1024;
/** Fallback wait before a remote-initiated shutdown, when the raw response is not reachable. */
const RESPONSE_FLUSH_GRACE_MS = 250;
const CHANNEL_SCOPES: ReadonlySet<RemoteChannelScope> = new Set(['session', 'protocol', 'http']);

interface NodeRequestBindings {
  incoming?: { socket?: { remoteAddress?: string } };
  sealedDeviceId?: string;
  /** Set only on a sealed re-dispatch, after the gateway checked the step-up assertion. */
  sealedStepUp?: 'verified' | 'not-required';
}

function isChannelScope(value: unknown): value is RemoteChannelScope {
  return typeof value === 'string' && CHANNEL_SCOPES.has(value as RemoteChannelScope);
}

export interface RemoteRoutesOptions {
  timer?: RemoteTimer;
  cloudLaunch?: import('../remoteAccessStore').RemoteAccessStoreAsync['cloudLaunch'];
  remote: RemoteAccess;
  onLiveActivityEnrolled?: (entry: {
    notificationId: string;
    registration: import('../../types/remoteContract').LiveActivityRegistration;
  }) => void;
  /** With more than one transport: turns all of them off, for the host's own global off. */
  disableAll?: () => Promise<void>;
  /** With more than one transport: the one serving this request, for work that outlives it. */
  current?: () => RemoteAccess;
  /** Re-checks which tunnel binaries are installed; a local `GET /api/remote?refresh=1` waits for it. */
  refreshAvailability?: () => Promise<void>;
  /** `endpoints` lists extra origins the owner opted in to publishing in the roster, such as a tailnet name. */
  federationHost?():
    | { hostId: string; hostPublicKey: string; enrollmentGeneration?: number; endpoints?: string[] }
    | undefined;
  /** Consumes only the local issuer's account proof, bound to this request and host. */
  pairingAccount?: (proof: string, request: AuthPairingRequest) => Promise<AuthPairingIdentity | undefined>;
  /** Enables the account step on the remote pairing page, never on local attach or personal QR pairing. */
  accountPairing?(): boolean;
  bindAccountDevice?: (pairingId: string, trustedDeviceId: string) => Promise<boolean>;
  unlinkAccount?: (sealedDeviceId: string) => Promise<boolean>;
  claimAccount?: (claim: import('@agimon-ai/po-core').FederationEnvelope<'po/hub-claim/v1'>) => Promise<boolean>;
  enrollAccount?: (
    pairingId: string,
    proof: import('@agimon-ai/po-core').FederationEnvelope<'po/hub-enrollment/v1'>,
    trustedDeviceId?: string,
  ) => Promise<import('@agimon-ai/po-core').FederationEnvelope<'po/hub-enrollment/v1'> | undefined>;
  /** Which listener a request arrived on, so control-plane routes can stay local. */
  listenerOf: (context: Context) => GuardListener;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

async function readJson(context: Context): Promise<Record<string, unknown> | undefined> {
  try {
    const body: unknown = await context.req.json();
    return isRecord(body) ? body : undefined;
  } catch {
    return undefined;
  }
}

/**
 * Runs an action once this response has reached the wire.
 *
 * Both callers tear down the listener carrying their own response, and the
 * difference between a confirmed answer and a socket error the caller cannot
 * distinguish from a failure is doing it in this order.
 */
function afterResponse(context: Context, timer: RemoteTimer, action: () => void): void {
  const outgoing = (context.env as { outgoing?: { once: (event: string, listener: () => void) => void } }).outgoing;
  if (outgoing === undefined) {
    timer(action, RESPONSE_FLUSH_GRACE_MS);
    return;
  }
  outgoing.once('finish', action);
}

/** What the credential is called in the device list; the user agent is the only hint available. */
function labelFrom(context: Context): string {
  return sanitizeUserAgent(context.req.header('user-agent'));
}

/**
 * Cloudflare's normalized client address on the tunnel listener, with the
 * actual socket peer as the fallback for local and direct requests.
 *
 * A local process can forge the Cloudflare header, but local processes are
 * already outside this internet-client throttle boundary. Cloudflare is the
 * trusted proxy and overwrites this header for public requests.
 */
function sourceAddressOf(context: Context, listener: GuardListener): string | undefined {
  const socketPeer = (context.env as NodeRequestBindings | undefined)?.incoming?.socket?.remoteAddress;
  if (listener !== 'tunnel') return socketPeer;
  const edgeAddress = sanitizeEdgeIp(context.req.header(EDGE_IP_HEADER));
  return edgeAddress === 'unknown' ? socketPeer : `cloudflare:${edgeAddress}`;
}

function limitedJsonBody(maxSize: number): MiddlewareHandler {
  return bodyLimit({
    maxSize,
    onError: (context) => context.json({ error: 'The request body is too large.' }, PAYLOAD_TOO_LARGE),
  });
}

function createPublicRequestBudget(isLocal: (context: Context) => boolean): MiddlewareHandler {
  let active = 0;
  return async (context, next) => {
    if (isLocal(context)) return next();
    if (active >= PUBLIC_REQUEST_CONCURRENCY) {
      context.header('Retry-After', '1');
      return context.json({ error: 'Too many public requests are already in progress.' }, TOO_MANY);
    }
    active += 1;
    try {
      await next();
    } finally {
      active -= 1;
    }
  };
}

function createPublicBeginLimit(): (source: string) => boolean {
  const windows = new Map<string, { count: number; startedAt: number }>();
  return (source) => {
    const at = Date.now();
    let window = windows.get(source);
    if (window === undefined || at - window.startedAt >= PUBLIC_BEGIN_WINDOW_MS) {
      if (window === undefined && windows.size >= PUBLIC_BEGIN_SOURCE_LIMIT) {
        const oldest = windows.keys().next().value as string | undefined;
        if (oldest !== undefined) windows.delete(oldest);
      }
      window = { count: 0, startedAt: at };
      windows.delete(source);
      windows.set(source, window);
    }
    if (window.count >= PUBLIC_BEGIN_LIMIT) return false;
    window.count += 1;
    return true;
  };
}

/**
 * Registers the pairing surface and the remote-access control plane.
 *
 * Split by who may reach them, not by shape. The pairing, passkey sign-in, and
 * device sign-in routes are the only unauthenticated ones on the tunnel listener
 * (pinned in `PUBLIC_PAIRING_ROUTES`), so each is small, bounded, and echoes
 * nothing from its request. The control plane is mostly local-only:
 * minting a code, approving, denying, and changing settings all stay at the
 * machine, because a device that can do them can make its own access permanent.
 * Turning remote access off and revoking a credential are allowed remotely, on
 * the grounds that a panic button is worth more from the phone than the desk.
 */
export function registerRemoteRoutes(app: Hono, options: RemoteRoutesOptions): void {
  const { remote } = options;
  const isLocal = (context: Context): boolean => options.listenerOf(context) === 'local';
  const localOnly = (context: Context): Response | undefined =>
    isLocal(context) ? undefined : context.json({ error: 'This action is only available on the host.' }, FORBIDDEN);
  const publicBudget = createPublicRequestBudget(isLocal);
  const publicBeginAllowed = createPublicBeginLimit();
  const deviceAuthBeginAllowed = createPublicBeginLimit();
  const sealedDeviceOf = (context: Context): string | undefined =>
    (context.env as NodeRequestBindings | undefined)?.sealedDeviceId;
  const publicDeadline = timeout(
    PUBLIC_REQUEST_TIMEOUT_MS,
    () =>
      new HTTPException(REQUEST_TIMEOUT, {
        res: Response.json({ error: 'The public request timed out.' }, { status: REQUEST_TIMEOUT }),
      }),
  );
  const authenticatedCeremonyCaller = (context: Context): string => {
    const trusted = (context.env as NodeRequestBindings | undefined)?.sealedDeviceId;
    const deviceId = trusted ?? remote.authorize(getCookie(context, DEVICE_COOKIE, 'host'));
    return deviceId === undefined ? 'local' : `device:${deviceId}`;
  };
  const registrationCaller = (context: Context): string | undefined => {
    const caller = authenticatedCeremonyCaller(context);
    return isLocal(context) || caller !== 'local' ? caller : undefined;
  };
  const publicCeremonyCaller = (context: Context, create: boolean): string | undefined => {
    let token = getCookie(context, CEREMONY_CALLER_COOKIE, 'host');
    if (token !== undefined && !CEREMONY_CALLER_TOKEN.test(token)) token = undefined;
    if (token === undefined && create) token = Base64Url.encode(crypto.getRandomValues(new Uint8Array(16)));
    if (token !== undefined && create) {
      setCookie(context, CEREMONY_CALLER_COOKIE, token, {
        prefix: 'host',
        httpOnly: true,
        sameSite: 'Strict',
        maxAge: CEREMONY_CALLER_MAX_AGE_SECONDS,
      });
    }
    return token === undefined ? undefined : `public:${token}`;
  };
  app.get(PAIRING_PAGE_ROUTE, (context) => {
    const nonce = Base64.encode(crypto.getRandomValues(new Uint8Array(NONCE_BYTES)));
    const localTrust = options.listenerOf(context) === 'local' ? remote.bundleTrust() : undefined;
    return context.body(
      pairingPageHtml({
        nonce,
        ...(localTrust === undefined ? {} : { localTrust }),
        accountPairing: !isLocal(context) && options.accountPairing?.() === true,
      }),
      200,
      pairingPageHeaders(nonce),
    );
  });

  app.post(PAIRING_CLAIM_ROUTE, publicBudget, publicDeadline, limitedJsonBody(PAIRING_BODY_BYTES), async (context) => {
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return context.json({ error: 'The request body must be JSON.' }, BAD_REQUEST);
    }
    if (
      !isRecord(body) ||
      typeof body.code !== 'string' ||
      body.code === '' ||
      (body.accountRequired !== undefined && typeof body.accountRequired !== 'boolean') ||
      (body.clientCommitment !== undefined &&
        (body.accountRequired === true ||
          typeof body.clientCommitment !== 'string' ||
          !/^[A-Za-z0-9_-]{42}[AEIMQUYcgkosw048]$/u.test(body.clientCommitment))) ||
      Object.keys(body).some((key) => key !== 'code' && key !== 'accountRequired' && key !== 'clientCommitment')
    ) {
      return context.json({ error: 'A code and an optional accountRequired boolean are required.' }, BAD_REQUEST);
    }
    const accountRequired = body.accountRequired === true;
    const host = accountRequired ? options.federationHost?.() : undefined;
    if (accountRequired && (!host || !options.pairingAccount)) {
      return context.json({ error: 'Account pairing is unavailable on this host.' }, SERVICE_UNAVAILABLE);
    }
    if (isLocal(context)) return context.json({ error: 'Claim this invitation from a remote device.' }, FORBIDDEN);
    const outcome = remote.claim({
      code: body.code,
      ...(body.clientCommitment ? { clientCommitment: body.clientCommitment } : {}),
      userAgent: context.req.header('user-agent'),
      edgeIp: context.req.header(EDGE_IP_HEADER),
      sourceAddress: sourceAddressOf(context, options.listenerOf(context)),
      ...(accountRequired ? { accountRequired: true } : {}),
    });
    if (outcome.ok)
      return context.json(
        {
          requestId: outcome.requestId,
          approvalExpiresAt: outcome.approvalExpiresAt,
          approvalRemainingMs: outcome.approvalRemainingMs,
          status: 'pending',
          ...(host ? { accountRequired: true, hostPublicKey: host.hostPublicKey } : {}),
        },
        ACCEPTED,
      );
    if (outcome.code === 'unknown_code') return context.json({ error: 'That code is not valid.' }, GONE);
    return context.json({ error: 'Too many attempts.' }, TOO_MANY);
  });

  app.post(
    PAIRING_ACCOUNT_ROUTE,
    publicBudget,
    publicDeadline,
    limitedJsonBody(PAIRING_BODY_BYTES),
    async (context) => {
      const body = await readJson(context);
      if (
        !body ||
        Object.keys(body).length !== 2 ||
        typeof body.requestId !== 'string' ||
        !/^[A-Za-z0-9_-]{1,128}$/u.test(body.requestId) ||
        typeof body.proof !== 'string' ||
        !/^[a-f0-9]{64}$/u.test(body.proof)
      ) {
        return context.json({ error: 'A pending request id and account proof are required.' }, BAD_REQUEST);
      }
      const host = options.federationHost?.();
      if (!host || !options.pairingAccount) {
        remote.pairingProofFailed(body.requestId, true);
        return context.json({ error: 'Account pairing is unavailable on this host.' }, SERVICE_UNAVAILABLE);
      }
      if (remote.pairingStatus(body.requestId) !== 'pending')
        return context.json({ error: 'That pairing is no longer pending.' }, CONFLICT);
      try {
        const account = await options.pairingAccount(body.proof, {
          requestId: body.requestId,
          hostPublicKey: host.hostPublicKey,
        });
        if (!account) {
          remote.pairingProofFailed(body.requestId, false);
          return context.json({ error: 'That account proof was refused.' }, UNAUTHORIZED);
        }
        if (
          context.finalized ||
          context.req.raw.signal.aborted ||
          options.federationHost?.()?.hostPublicKey !== host.hostPublicKey ||
          !remote.bindPairingAccount(body.requestId, account)
        ) {
          return context.json({ error: 'That pairing is no longer waiting for account verification.' }, CONFLICT);
        }
        return context.json({ status: 'pending' }, ACCEPTED);
      } catch {
        remote.pairingProofFailed(body.requestId, true);
        return context.json({ error: 'Account verification is unavailable.' }, SERVICE_UNAVAILABLE);
      }
    },
  );

  app.get(PAIRING_STATUS_ROUTE, (context) => {
    const requestId = context.req.query(PAIRING_STATUS_QUERY);
    if (requestId === undefined) return context.json({ error: 'A request id is required.' }, BAD_REQUEST);
    const status = remote.pairingStatus(requestId);
    if (status === undefined) return context.json({ error: 'No such pairing request.' }, NOT_FOUND);
    if (status !== 'approved') return context.json({ status });
    const redeemed = remote.redeem(requestId);
    if (redeemed === undefined) return context.json({ status: 'consumed' });
    // Secure is a constant, never derived. cloudflared terminates TLS at the
    // edge and forwards plaintext, so the request scheme here is http and
    // x-forwarded-proto is attacker-controllable; hono's host prefix hardcodes
    // Secure, Path=/ and no Domain, and throws if they are contradicted.
    setCookie(context, DEVICE_COOKIE, redeemed.token, {
      prefix: 'host',
      httpOnly: true,
      sameSite: 'Lax',
      maxAge: redeemed.maxAgeSeconds,
    });
    return context.json({
      status: 'approved',
      bundleTrust: remote.bundleTrust(),
      hostPublicKey: remote.channelPublicKey(),
      federationHost: options.federationHost?.(),
    });
  });

  app.get(`${REMOTE_API_ROUTE}/cloud-launch`, (context) => {
    const refused = localOnly(context);
    if (refused) return refused;
    context.header('Cache-Control', 'no-store');
    const status = options.cloudLaunch?.read();
    return context.json(status ?? null);
  });
  app.post(`${REMOTE_API_ROUTE}/cloud-launch`, async (context) => {
    const refused = localOnly(context);
    if (refused) return refused;
    const launch = options.cloudLaunch;
    if (!launch) return context.json({ error: 'Cloud launch unavailable.' }, FORBIDDEN);
    const body = await readJson(context);
    if (typeof body?.enabled !== 'boolean' || context.req.header('content-type')?.split(';')[0] !== 'application/json')
      return context.json({ error: 'Expected a launch preference.' }, BAD_REQUEST);
    if (!(await launch.save(body.enabled)))
      return context.json({ error: 'Could not save launch preference.' }, CONFLICT);
    return context.json(launch.read());
  });

  app.get(REMOTE_API_ROUTE, async (context) => {
    // Only the host's own cockpit may ask for a fresh binary scan; a remote caller gets the cached answer.
    if (context.req.query('refresh') === '1' && isLocal(context)) await options.refreshAvailability?.();
    // So a remote caller's own row can be marked "this device" and it cannot
    // revoke itself by accident while hunting for a stale one.
    const self = remote.authorize(getCookie(context, DEVICE_COOKIE, 'host'));
    return context.json({ state: remote.state(self, isLocal(context)) });
  });

  app.post(`${REMOTE_API_ROUTE}/enable`, async (context) => {
    const refused = localOnly(context);
    if (refused) return refused;
    const outcome = await remote.enable();
    if (!outcome.ok) return context.json({ error: outcome.error }, BAD_GATEWAY);
    return context.json({ state: remote.state(undefined, true) });
  });

  // Deliberately reachable from a paired device: this is the panic button.
  app.post(`${REMOTE_API_ROUTE}/disable`, async (context) => {
    if (isLocal(context)) {
      await (options.disableAll?.() ?? remote.disable());
      return context.json({ state: remote.state(undefined, true) });
    }
    // Switching off from the phone tears down the listener carrying this very
    // response.
    // A paired device closes the connection it is on; the host's other transport stays as the owner left it.
    const own = options.current?.() ?? remote;
    afterResponse(context, options.timer ?? standaloneTimer, () => void own.disable());
    return context.json({ status: 'closing' }, ACCEPTED);
  });

  // Local only: a leaked address is retired from the host, and every phone scans a new code.
  app.post(`${REMOTE_API_ROUTE}/tailcat/rotate`, async (context) => {
    const refused = localOnly(context);
    if (refused) return refused;
    const outcome = await remote.rotateTailcatAddress();
    if (!outcome.ok) return context.json({ error: outcome.error }, BAD_GATEWAY);
    return context.json({ state: remote.state(undefined, true) });
  });

  app.post(`${REMOTE_API_ROUTE}/codes`, (context) => {
    const refused = localOnly(context);
    if (refused) return refused;
    const minted = remote.mintPairing();
    if (minted === undefined)
      return context.json({ error: 'Remote access or signed bundle publication is unavailable.' }, CONFLICT);
    return context.json(minted, CREATED);
  });

  app.post(`${REMOTE_API_ROUTE}/pairing/:id/approve`, (context) => {
    const refused = localOnly(context);
    if (refused) return refused;
    const id = remote.resolveApproval(context.req.param('id'));
    const outcome = id === undefined ? 'unknown' : remote.approve(id);
    if (outcome === 'approved') return context.json({ state: remote.state(undefined, true) });
    if (outcome === 'unknown') return context.json({ error: 'No such pairing request.' }, NOT_FOUND);
    return context.json({ error: `That request is ${outcome}.` }, CONFLICT);
  });

  app.post(`${REMOTE_API_ROUTE}/pairing/:id/deny`, (context) => {
    const refused = localOnly(context);
    if (refused) return refused;
    const id = remote.resolveApproval(context.req.param('id'));
    const outcome = id === undefined ? 'unknown' : remote.deny(id);
    if (outcome === 'denied') return context.json({ state: remote.state(undefined, true) });
    if (outcome === 'unknown') return context.json({ error: 'No such pairing request.' }, NOT_FOUND);
    return context.json({ error: 'That request is already settled.' }, CONFLICT);
  });

  app.delete(`${REMOTE_API_ROUTE}/devices/:id`, async (context) => {
    if (!(await remote.revokeDevice(context.req.param('id')))) {
      return context.json({ error: 'No such device.' }, NOT_FOUND);
    }
    return context.json({ state: remote.state(undefined, isLocal(context)) });
  });

  // Registration is direct so the approved phone can enrol before opening the
  // cockpit. On the tunnel listener, the device cookie remains mandatory.
  app.get(`${REMOTE_API_ROUTE}/passkeys`, (context) => {
    const passkeys = remote.passkeys();
    return context.json({
      support: passkeys.support(),
      credentials: passkeys.list().map(({ id, label, createdAt, lastUsedAt }) => ({
        id,
        label,
        createdAt: new Date(createdAt).toISOString(),
        lastUsedAt: new Date(lastUsedAt).toISOString(),
      })),
    });
  });

  /**
   * Registers a native device. Sealed only, so the relay never reads the keys, and only from a session
   * the host approved by QR. Unsealed requests never get here on the tunnel listener; this check
   * covers the loopback one too.
   */
  app.post(
    `${REMOTE_API_ROUTE}/federation/unlink`,
    limitedJsonBody(TRUSTED_DEVICE_REGISTER_BODY_BYTES),
    async (context) => {
      const deviceId = sealedDeviceOf(context);
      if (!deviceId || !options.unlinkAccount) return context.json({ error: 'Hub unlink unavailable.' }, UNAUTHORIZED);
      const body = await readJson(context);
      const trustedDeviceId = remote.state(deviceId).trustedDevices?.find((device) => device.self)?.id;
      const pinnedDeviceId = trustedDeviceId ?? (remote.trustKind(deviceId) === 'pairing' ? deviceId : undefined);
      try {
        if (pinnedDeviceId && body?.reason === 'owner-request' && (await options.unlinkAccount(pinnedDeviceId)))
          return context.json({ unlinked: true });
      } catch {
        return context.json({ error: 'Hub unlink refused.' }, FORBIDDEN);
      }
      return context.json({ error: 'Hub unlink refused.' }, FORBIDDEN);
    },
  );

  app.post(
    `${REMOTE_API_ROUTE}/federation/claim`,
    limitedJsonBody(TRUSTED_DEVICE_REGISTER_BODY_BYTES),
    async (context) => {
      if (!sealedDeviceOf(context)) return context.json({ error: 'A sealed paired device is required.' }, UNAUTHORIZED);
      if (!options.claimAccount) return context.json({ error: 'Account claims are unavailable.' }, UNAUTHORIZED);
      const body = await readJson(context);
      try {
        const accepted =
          body?.claim &&
          (await options.claimAccount(
            body.claim as import('@agimon-ai/po-core').FederationEnvelope<'po/hub-claim/v1'>,
          ));
        return accepted ? context.json({ claimed: true }) : context.json({ error: 'Hub claim refused.' }, FORBIDDEN);
      } catch {
        return context.json({ error: 'Hub claim refused.' }, FORBIDDEN);
      }
    },
  );

  app.post(
    `${REMOTE_API_ROUTE}/federation/enroll`,
    limitedJsonBody(TRUSTED_DEVICE_REGISTER_BODY_BYTES),
    async (context) => {
      const session = sealedDeviceOf(context);
      if (!session || remote.accountOf(session))
        return context.json({ error: 'A fresh sealed QR pairing is required.' }, FORBIDDEN);
      const body = await readJson(context);
      const proof = body?.enrollment as
        | import('@agimon-ai/po-core').FederationEnvelope<'po/hub-enrollment/v1'>
        | undefined;
      if (!proof?.payload) return context.json({ error: 'Account device proof required.' }, BAD_REQUEST);
      const { pairingId, pairedAt } = proof.payload;
      const legacy = remote.trustKind(session) === 'pairing';
      const trustedDeviceId = legacy ? undefined : remote.consumeEnrollmentGrant(session, pairingId, pairedAt);
      if (
        legacy
          ? pairingId !== session ||
            pairedAt !== Date.parse(remote.state(session).devices.find((device) => device.self)?.createdAt ?? '')
          : !trustedDeviceId
      )
        return context.json({ error: 'A fresh sealed QR pairing is required.' }, FORBIDDEN);
      let bound = false;
      try {
        if (!options.enrollAccount)
          return context.json({ error: 'Account enrollment is unavailable.' }, SERVICE_UNAVAILABLE);
        const enrollment = await options.enrollAccount(pairingId, proof, trustedDeviceId);
        bound = !!enrollment;
        return enrollment
          ? context.json({ enrollment }, CREATED)
          : context.json({ error: 'Account enrollment refused.' }, FORBIDDEN);
      } catch {
        return context.json({ error: 'Account enrollment refused.' }, FORBIDDEN);
      } finally {
        remote.federationResult(pairingId, bound);
      }
    },
  );

  app.post(TRUSTED_DEVICES_ROUTE + '/confirm', limitedJsonBody(TRUSTED_DEVICE_REGISTER_BODY_BYTES), async (context) => {
    const session = sealedDeviceOf(context);
    const body = await readJson(context);
    if (!session || !body || !remote.confirmDevice(session, body.trustedDeviceId))
      return context.json({ error: 'A matching signed device is required.' }, FORBIDDEN);
    return context.json({ confirmed: true });
  });

  app.post(TRUSTED_DEVICES_ROUTE, limitedJsonBody(TRUSTED_DEVICE_REGISTER_BODY_BYTES), async (context) => {
    const sessionDeviceId = sealedDeviceOf(context);
    if (sessionDeviceId === undefined)
      return context.json({ error: 'Devices register through the sealed gateway.' }, FORBIDDEN);
    if (remote.accountOf(sessionDeviceId))
      return context.json(
        { error: 'This account pairing reconnects with its passkey, not native device enrollment.' },
        FORBIDDEN,
      );
    const body = await readJson(context);
    if (body === undefined && remote.trustKind(sessionDeviceId) !== 'pairing-enrollment')
      return context.json({ error: 'The request body must be a JSON object.' }, BAD_REQUEST);
    const outcome = await remote.registerTrustedDevice(sessionDeviceId, body);
    if (outcome.ok) {
      if (outcome.reconnectRequired)
        return context.json(
          {
            trustedDeviceId: outcome.trustedDeviceId,
            reconnectRequired: true,
            pairingId: outcome.pairingId,
            pairedAt: outcome.pairedAt,
          },
          CREATED,
        );
      if (options.bindAccountDevice && !(await options.bindAccountDevice(sessionDeviceId, outcome.trustedDeviceId)))
        return context.json({ error: 'The account device binding could not be saved.' }, SERVICE_UNAVAILABLE);
      return context.json({ trustedDeviceId: outcome.trustedDeviceId }, CREATED);
    }
    if (outcome.reason === 'forbidden')
      return context.json({ error: 'Only a freshly paired session can register this device.' }, FORBIDDEN);
    if (outcome.reason === 'persistence')
      return context.json({ error: 'The trusted device could not be saved.' }, SERVICE_UNAVAILABLE);
    if (outcome.reason === 'full')
      return context.json({ error: 'Too many trusted devices. Revoke one first.' }, CONFLICT);
    if (outcome.reason === 'unavailable') return context.json({ error: 'Remote access is unavailable.' }, CONFLICT);
    return context.json({ error: 'The device keys or proofs were not valid.' }, BAD_REQUEST);
  });

  app.post(LIVE_ACTIVITY_ROUTE, limitedJsonBody(NATIVE_PUSH_BODY_BYTES), async (context) => {
    const deviceId = sealedDeviceOf(context);
    if (!deviceId) return context.json({ error: 'A sealed trusted device is required.' }, FORBIDDEN);
    const outcome = await remote.setLiveActivityRegistration(deviceId, await readJson(context));
    if (outcome.ok) {
      // The hook schedules stage 7 delivery after commit. A failed scheduling hook cannot undo durable enrollment.
      try {
        options.onLiveActivityEnrolled?.(structuredClone(outcome));
      } catch {
        return context.json({ error: 'Activity saved, immediate refresh unavailable.' }, SERVICE_UNAVAILABLE);
      }
      return context.json({ enrolled: true });
    }
    return context.json(
      { error: 'Activity enrollment refused.' },
      outcome.reason === 'persistence' ? SERVICE_UNAVAILABLE : outcome.reason === 'forbidden' ? FORBIDDEN : BAD_REQUEST,
    );
  });

  app.delete(LIVE_ACTIVITY_ROUTE, limitedJsonBody(NATIVE_PUSH_BODY_BYTES), async (context) => {
    const deviceId = sealedDeviceOf(context);
    if (!deviceId || !remote.isDeviceAuthorized(deviceId))
      return context.json({ error: 'A sealed trusted device is required.' }, FORBIDDEN);
    const id = remote.trustedDeviceOf(deviceId);
    if (!id) return context.json({ error: 'A trusted native session is required.' }, FORBIDDEN);
    const body = await readJson(context);
    if (
      !body ||
      Object.keys(body).length !== 2 ||
      typeof body.activityId !== 'string' ||
      typeof body.token !== 'string' ||
      body.activityId.length > 128 ||
      body.token.length > 4096
    )
      return context.json({ error: 'Activity identity and expected token required.' }, BAD_REQUEST);
    const removed = await remote.clearLiveActivityRegistration(id, body.activityId, body.token);
    return context.json({ removed });
  });

  // No cookie or body-supplied identity can substitute for the sealed session binding.
  app.post(NATIVE_PUSH_ROUTE, limitedJsonBody(NATIVE_PUSH_BODY_BYTES), async (context) => {
    const sessionDeviceId = sealedDeviceOf(context);
    if (sessionDeviceId === undefined)
      return context.json({ error: 'Native push requires a sealed trusted device session.' }, FORBIDDEN);
    const body = await readJson(context);
    if (body === undefined) return context.json({ error: 'A registration object is required.' }, BAD_REQUEST);
    const outcome = await remote.setNativePushRegistration(sessionDeviceId, body);
    if (outcome.ok) return context.json({ notificationId: outcome.notificationId });
    if (outcome.reason === 'forbidden')
      return context.json({ error: 'A trusted native session is required.' }, FORBIDDEN);
    if (outcome.reason === 'persistence')
      return context.json({ error: 'The registration could not be saved.' }, SERVICE_UNAVAILABLE);
    return context.json({ error: 'The native push registration is invalid.' }, BAD_REQUEST);
  });

  app.delete(NATIVE_PUSH_ROUTE, limitedJsonBody(NATIVE_PUSH_BODY_BYTES), async (context) => {
    const sessionDeviceId = sealedDeviceOf(context);
    if (sessionDeviceId === undefined)
      return context.json({ error: 'Native push requires a sealed trusted device session.' }, FORBIDDEN);
    const outcome = await remote.setNativePushRegistration(sessionDeviceId, undefined);
    if (outcome.ok) return context.json({ notificationId: outcome.notificationId });
    if (outcome.reason === 'persistence')
      return context.json({ error: 'The registration could not be saved.' }, SERVICE_UNAVAILABLE);
    return context.json({ error: 'A trusted native session is required.' }, FORBIDDEN);
  });

  /**
   * Revokes a trusted device and every session it holds. From the host, or from a sealed caller that
   * passed step-up. A quick-tunnel browser cannot step up, so it is told where revoking works.
   */
  app.delete(`${TRUSTED_DEVICES_ROUTE}/:id`, async (context) => {
    const stepUp = (context.env as NodeRequestBindings | undefined)?.sealedStepUp;
    if (!isLocal(context) && stepUp !== 'verified')
      return context.json({ error: 'Revoke from the host or a trusted native device.' }, FORBIDDEN);
    if (!(await remote.revokeTrustedDevice(context.req.param('id')))) {
      if (remote.state().trustedDevices.some((record) => record.id === context.req.param('id')))
        return context.json({ error: 'The trusted device could not be removed.' }, SERVICE_UNAVAILABLE);
      return context.json({ error: 'No such trusted device.' }, NOT_FOUND);
    }
    return context.json({
      state: remote.state(isLocal(context) ? undefined : sealedDeviceOf(context), isLocal(context)),
    });
  });

  /**
   * Public reconnect challenge for a trusted native device. Rate limited on its own, and the answer has
   * the same shape for an unknown id, so probing cannot list devices.
   */
  app.post(
    DEVICE_AUTH_CHALLENGE_ROUTE,
    publicBudget,
    publicDeadline,
    limitedJsonBody(DEVICE_AUTH_CHALLENGE_BODY_BYTES),
    async (context) => {
      const listener = options.listenerOf(context);
      const source = sourceAddressOf(context, listener) ?? 'unknown';
      if (listener === 'tunnel' && !deviceAuthBeginAllowed(source)) {
        context.header('Retry-After', '60');
        return context.json({ error: 'Too many device sign-in attempts. Try again shortly.' }, TOO_MANY);
      }
      const body = await readJson(context);
      const begun = remote.beginDeviceAuth({ trustedDeviceId: body?.trustedDeviceId, nonce: body?.nonce });
      if (begun.ok) {
        const { challengeId, challenge, hostPublicKey, attestation } = begun;
        return context.json({ challengeId, challenge, hostPublicKey, attestation });
      }
      if (begun.reason === 'invalid')
        return context.json({ error: 'A trustedDeviceId and a 32-byte nonce are required.' }, BAD_REQUEST);
      return context.json({ error: 'Device sign-in is unavailable.' }, CONFLICT);
    },
  );

  /** Completes a device sign-in. Any failure is the same plain 401. */
  app.post(
    DEVICE_AUTH_AUTHENTICATE_ROUTE,
    publicBudget,
    publicDeadline,
    limitedJsonBody(DEVICE_AUTH_AUTHENTICATE_BODY_BYTES),
    async (context) => {
      const session = await remote.finishDeviceAuth(await readJson(context));
      if (session === undefined) return context.json({ error: 'Device sign-in failed.' }, UNAUTHORIZED);
      // Same attributes as passkey sign-in: Secure, Path=/, Domain-less through the host prefix.
      setCookie(context, DEVICE_COOKIE, session.token, {
        prefix: 'host',
        httpOnly: true,
        sameSite: 'Lax',
        maxAge: session.maxAgeSeconds,
      });
      return context.json({ ok: true });
    },
  );

  app.post(
    PASSKEY_REGISTER_BEGIN_ROUTE,
    publicBudget,
    publicDeadline,
    limitedJsonBody(PASSKEY_BEGIN_BODY_BYTES),
    async (context) => {
      const caller = registrationCaller(context);
      if (caller === undefined) return context.json({ error: 'This device is not paired.' }, UNAUTHORIZED);
      const begun = await remote.passkeys().beginRegistration(caller, labelFrom(context));
      if (begun === undefined) return context.json({ error: remote.passkeys().support() }, CONFLICT);
      return context.json(begun);
    },
  );

  app.post(
    PASSKEY_REGISTER_FINISH_ROUTE,
    publicBudget,
    publicDeadline,
    limitedJsonBody(PASSKEY_FINISH_BODY_BYTES),
    async (context) => {
      const caller = registrationCaller(context);
      if (caller === undefined) return context.json({ error: 'This device is not paired.' }, UNAUTHORIZED);
      const body = await readJson(context);
      if (body === undefined || typeof body.ceremonyId !== 'string' || !('response' in body)) {
        return context.json({ error: 'A ceremonyId and response are required.' }, BAD_REQUEST);
      }
      const outcome = await remote
        .passkeys()
        .finishRegistration(body.ceremonyId, caller, body.response, labelFrom(context));
      if (!outcome.ok) return context.json({ error: outcome.error }, BAD_REQUEST);
      return context.json({ id: outcome.id });
    },
  );

  // Sign-in is reachable unauthenticated on purpose: proving a registered
  // passkey is how a returning device gets a session without another QR.
  app.post(
    PASSKEY_AUTH_BEGIN_ROUTE,
    publicBudget,
    publicDeadline,
    limitedJsonBody(PASSKEY_BEGIN_BODY_BYTES),
    async (context) => {
      const listener = options.listenerOf(context);
      const source = sourceAddressOf(context, listener) ?? 'unknown';
      if (listener === 'tunnel' && !publicBeginAllowed(source)) {
        context.header('Retry-After', '60');
        return context.json({ error: 'Too many passkey sign-in attempts. Try again shortly.' }, TOO_MANY);
      }
      const caller = publicCeremonyCaller(context, true);
      if (caller === undefined) return context.json({ error: 'Could not start this sign-in.' }, CONFLICT);
      const begun = await remote.passkeys().beginAuthentication(caller);
      if (begun === undefined) return context.json({ error: 'Passkeys are unavailable.' }, CONFLICT);
      return context.json(begun);
    },
  );

  app.post(
    PASSKEY_AUTH_FINISH_ROUTE,
    publicBudget,
    publicDeadline,
    limitedJsonBody(PASSKEY_FINISH_BODY_BYTES),
    async (context) => {
      const body = await readJson(context);
      if (body === undefined || typeof body.ceremonyId !== 'string' || !('response' in body)) {
        return context.json({ error: 'A ceremonyId and response are required.' }, BAD_REQUEST);
      }
      const caller = publicCeremonyCaller(context, false);
      if (caller === undefined)
        return context.json({ error: 'That sign-in was not started by this browser.' }, UNAUTHORIZED);
      const outcome = await remote.passkeys().finishAuthentication(body.ceremonyId, caller, body.response);
      if (!outcome.ok) return context.json({ error: outcome.error }, UNAUTHORIZED);
      const hostPublicKey = remote.channelPublicKey();
      if (hostPublicKey === undefined) return context.json({ error: 'Sealed channels are unavailable.' }, CONFLICT);
      const session = remote.sessionForPasskey(outcome.credential.label, outcome.credential.account);
      setCookie(context, DEVICE_COOKIE, session.token, {
        prefix: 'host',
        httpOnly: true,
        sameSite: 'Lax',
        maxAge: session.maxAgeSeconds,
      });
      return context.json({ ok: true, hostPublicKey });
    },
  );

  app.delete(`${REMOTE_API_ROUTE}/passkeys/:id`, async (context) => {
    const refused = localOnly(context);
    if (refused) return refused;
    if (!(await remote.passkeys().forget(context.req.param('id')))) {
      return context.json({ error: 'No such passkey.' }, NOT_FOUND);
    }
    return context.json({ ok: true });
  });

  /** A challenge bound to one action, so it cannot be replayed to authorise another. */
  app.post(`${REMOTE_API_ROUTE}/challenge`, async (context) => {
    const body = await readJson(context);
    if (body === undefined || !isStepUpAction(body.action)) {
      return context.json({ error: 'A known action is required.' }, BAD_REQUEST);
    }
    const deviceId = sealedDeviceOf(context) ?? remote.authorize(getCookie(context, DEVICE_COOKIE, 'host'));
    // A device-key session answers with its biometric key, never a passkey.
    if (deviceId !== undefined && remote.trustKind(deviceId) === 'device-key') {
      const challenge = remote.beginDeviceStepUp(deviceId, body.action);
      if (challenge === undefined) return context.json({ error: 'Device step-up is unavailable.' }, CONFLICT);
      return context.json(challenge);
    }
    const begun = await remote.passkeys().beginStepUp(authenticatedCeremonyCaller(context), body.action);
    if (begun === undefined) return context.json({ error: 'Passkeys are unavailable.' }, CONFLICT);
    return context.json(begun);
  });

  /**
   * Completes the sealed channel for the calling device.
   *
   * Unsealed by necessity: this is the request that establishes sealing. It
   * carries only a public key, which is safe for the relay to see, and needs the
   * host key delivered by an approved QR or successful passkey sign-in.
   */
  app.post(REMOTE_CHANNEL_ROUTE, limitedJsonBody(CHANNEL_BODY_BYTES), async (context) => {
    const device = remote.authorize(getCookie(context, DEVICE_COOKIE, 'host'));
    if (device === undefined) return context.json({ error: 'This device is not paired.' }, UNAUTHORIZED);
    // A device-key session opened all of its channels inside the signed sign-in; adding one here would
    // let a relay holding the cookie splice in its own key.
    if (remote.trustKind(device) === 'device-key')
      return context.json({ error: 'This session opened its channels at sign-in.' }, FORBIDDEN);
    const body = await readJson(context);
    if (body === undefined || typeof body.clientPublicKey !== 'string' || !isChannelScope(body.scope)) {
      return context.json({ error: 'A clientPublicKey and known scope are required.' }, BAD_REQUEST);
    }
    if (remote.trustKind(device) === 'pairing-enrollment' && body.scope !== 'http')
      return context.json({ error: 'Enrollment requires HTTP.' }, FORBIDDEN);
    if (!remote.openChannel(device, body.scope, body.clientPublicKey)) {
      return context.json({ error: 'That key did not complete a fresh channel.' }, BAD_REQUEST);
    }
    return context.json({ ok: true });
  });

  app.put(`${REMOTE_API_ROUTE}/settings`, async (context) => {
    const refused = localOnly(context);
    if (refused) return refused;
    let body: unknown;
    try {
      body = await context.req.json();
    } catch {
      return context.json({ error: 'The request body must be JSON.' }, BAD_REQUEST);
    }
    if (!isRecord(body)) return context.json({ error: 'The settings must be an object.' }, BAD_REQUEST);
    // A bad tailnet name must not fall back to a public quick tunnel the way other corrections do.
    if (isRecord(body.tunnel) && body.tunnel.kind === 'tailscale' && !isTailscaleServeHostname(body.tunnel.hostname))
      return context.json({ error: 'Enter the device DNS name, like device.tailnet.ts.net.' }, BAD_REQUEST);
    const settings = await remote.updateSettings(body);
    return context.json({ settings });
  });
}
