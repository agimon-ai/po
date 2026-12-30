import type { AccountRelayPrincipal } from '@agimon-ai/po-core/protocol';
import type { RemoteRuntimeOptions } from '@agimon-ai/po-remote';
import { servePrivateRelayPeer } from '@agimon-ai/po-web-security/node';
import { Base64Url, Hex } from 'effect/encoding';

import { cliHost } from '../../bin/hostBootstrap';
import { hostDisplayName } from './hostDisplayName';
import {
  connectPrivateRelayHost,
  deliverRelayTerminal,
  privateRelayCapabilityHash,
  privateRelayRoute,
  privateRelayUrl,
  type PrivateRelayCarrier,
  type PrivateRelayCarrierPorts,
} from './privateRelayCarrier';
import { createPrivateRelayGrant, type RelayGrantAccess, type RelayGrantPorts } from './privateRelayGrant';

const ADMISSION_WAIT_MS = 15_000;
const ADMISSION_POLL_MS = 100;

/**
 * Where this computer joins the broker, and the join capability. The capability is a secret: never put this
 * object, or the capability in it, in a notice, a log or an error.
 */
export interface PrivateRelayConfiguration {
  origin: string;
  org: string;
  host: string;
  capability: string;
}

/**
 * Opt-in only: nothing is read unless one of the four names is set, and then all four are required. The
 * relay is the whole exposure, so it never combines with the private LAN listener.
 *
 * The capability is named by the operator rather than made at start. A phone keeps the one in its QR, so a
 * value made fresh at each start would lock every paired phone out after a restart.
 */
export function privateRelayConfiguration(
  environment: Record<string, string | undefined>,
): PrivateRelayConfiguration | undefined {
  const origin = environment.PO_PRIVATE_RELAY_ORIGIN?.trim();
  const org = environment.PO_PRIVATE_RELAY_ORG?.trim();
  const host = environment.PO_PRIVATE_RELAY_HOST?.trim();
  const capability = environment.PO_PRIVATE_RELAY_CAPABILITY?.trim();
  if (origin === undefined && org === undefined && host === undefined && capability === undefined) return undefined;
  if (!origin || !org || !host || !capability)
    throw new Error(
      'Private relay requires PO_PRIVATE_RELAY_ORIGIN, PO_PRIVATE_RELAY_ORG, PO_PRIVATE_RELAY_HOST and PO_PRIVATE_RELAY_CAPABILITY.',
    );
  // Names the broker route and refuses anything but a bare https origin, before the runtime starts.
  privateRelayUrl(origin, org, host);
  try {
    privateRelayCapabilityHash(capability);
  } catch {
    // Says what shape is needed, never what was given.
    throw new Error('PO_PRIVATE_RELAY_CAPABILITY must be 32 random bytes as base64url (43 characters).');
  }
  return { origin: new URL(origin).origin, org, host, capability };
}

/** The header a Cloud stream's request names its caller in. Honoured only on a stream the broker tagged `cloud`. */
export const CLOUD_CALLER_HEADER = 'x-po-cloud-caller';

/** Only the broker-tagged stream can carry this assertion. Match against live host authority. */
export function matchCloudCaller(header: string | null, grant: RelayGrantAccess): AccountRelayPrincipal | undefined {
  if (!header || header.length > 4096) return undefined;
  try {
    const {
      protocolVersion,
      issuer,
      org,
      hostId,
      subject,
      linkBinding,
      grantEpoch,
      enrollmentGeneration,
      deviceAdmissionId,
    } = JSON.parse(header) as AccountRelayPrincipal;
    const caller = {
      protocolVersion,
      issuer,
      org,
      hostId,
      subject,
      linkBinding,
      grantEpoch,
      enrollmentGeneration,
      deviceAdmissionId,
    };
    return grant.admit(caller) ? caller : undefined;
  } catch {
    return undefined;
  }
}

export interface PrivateRelayComposition {
  configuration: PrivateRelayConfiguration;
  /** The saved Cloud link's linker. Absent for an environment-configured carrier, which is not a Cloud account link. */
  subject?: string;
  grant?: RelayGrantAccess;
  /** Hands a request from a broker-tagged Cloud stream to the remote runtime's Cloud authorization. */
  fetchCloud?: (request: Request, caller: AccountRelayPrincipal) => Promise<Response>;
  /** The enrolled team and host id, once this computer has one. */
  enrolled: () => Promise<{ networkId: string; hostId: string } | undefined>;
  /** Signs with the persistent bundle signer. Undefined while no shell is published. */
  attest: (
    tag: 'po/private-relay-host/v1' | 'po/private-relay-channel/v1',
    fields: readonly string[],
  ) => string | undefined;
  /** Hands a request from an admitted stream to the remote runtime's authorization. */
  fetch: (request: Request) => Promise<Response>;
  onNotice: (message: string) => void;
  onDiagnostic?: PrivateRelayCarrierPorts['onDiagnostic'];
  build?: string;
  /** Test seams. */
  connect?: (ports: PrivateRelayCarrierPorts) => PrivateRelayCarrier;
  servePeer?: typeof servePrivateRelayPeer;
}

/** The `privateRelay` option for the remote runtime. The carrier opens only when remote access is enabled. */
export function createPrivateRelayOptions(
  composition: PrivateRelayComposition,
): NonNullable<RemoteRuntimeOptions['privateRelay']> {
  const { origin, org, host, capability } = composition.configuration;
  const connect = composition.connect ?? connectPrivateRelayHost;
  const servePeer = composition.servePeer ?? servePrivateRelayPeer;
  const route = privateRelayRoute(org, host);
  return {
    origin,
    pairingRoute: route,
    capability,
    async open() {
      const enrolled = await composition.enrolled();
      if (enrolled?.networkId !== org || enrolled.hostId !== host)
        throw new Error(
          enrolled
            ? `Private relay is set for team ${org} and host ${host}, but this computer is enrolled as team ${enrolled.networkId} and host ${enrolled.hostId}.`
            : 'Private relay needs this computer to be enrolled in a team first.',
        );
      const grant = composition.grant;
      if (composition.subject !== undefined && !grant?.snapshot().enabled)
        throw new Error('Review remote access on this computer before connecting.');
      let incompatibility: string | undefined;
      const carrier = connect({
        ...(grant
          ? {
              grant,
              onIncompatible: (message: string) => {
                incompatibility = message;
              },
            }
          : {}),
        origin,
        org,
        host,
        capability,
        attest: composition.attest,
        onNotice: composition.onNotice,
        ...(composition.onDiagnostic ? { onDiagnostic: composition.onDiagnostic } : {}),
        ...(composition.build ? { build: composition.build } : {}),
        serve: (client) => {
          if (client.source === 'cloud' && (!grant || !composition.subject || !composition.fetchCloud))
            throw new Error('No Cloud link.');
          // One request per Cloud stream: the broker opens a new admitted peer for every request.
          let used = false;
          return servePeer({
            crypto: cliHost.webSecurityCrypto,
            origin,
            route,
            send: (bytes) => client.send(bytes),
            close: () => client.close(),
            attest: composition.attest,
            fetch: async (request) => {
              const named = request.headers.get(CLOUD_CALLER_HEADER);
              // Provenance is the stream's, so ordinary relay traffic presenting it is refused, never downgraded.
              if (client.source !== 'cloud') {
                return named === null
                  ? composition.fetch(request)
                  : Response.json({ error: 'Not a Cloud stream.' }, { status: 403 });
              }
              // Consumed before any await, so a second request cannot slip in while the first is read.
              if (used) return Response.json({ error: 'A Cloud stream carries one request.' }, { status: 403 });
              used = true;
              const caller = matchCloudCaller(named, grant!);
              if (!caller)
                return Response.json(
                  {
                    error: 'This Cloud caller is not linked to this computer.',
                  },
                  { status: 403 },
                );
              return composition.fetchCloud!(request, caller);
            },
          });
        },
      });
      // Enabling reports an honest result: a broker that never admits this computer is a failure, not a silent wait.
      for (let waited = 0; !carrier.ready(); waited += ADMISSION_POLL_MS) {
        if (incompatibility) {
          carrier.close();
          throw new Error(incompatibility);
        }
        if (waited >= ADMISSION_WAIT_MS) {
          carrier.close();
          throw new Error(
            'The private relay did not admit this computer. Check that it is enrolled and the origin is right.',
          );
        }
        await cliHost.sleep(ADMISSION_POLL_MS);
      }
      return { close: (reason?: 'time-limit') => carrier.close(reason) };
    },
  };
}

/** Better Auth's device authorization (RFC 8628): the host asks a code, the person allows it in Po Cloud. */
const DEVICE_CODE_PATH = '/api/auth/device/code';
/** Redeems the allowed code for a relay membership, never a session. */
const FINISH_PATH = '/api/auth/private-relay/link/finish';
const RELAY_CLIENT_ID = 'po-relay-host';
const DEVICE_CODE = /^[A-Za-z0-9_-]{16,191}$/u;
const USER_CODE = /^[A-Za-z0-9-]{4,16}$/u;
const PENDING = new Set(['authorization_pending', 'slow_down']);
const MAX_LINK_RESPONSE_BYTES = 4096;
const MAX_LINK_AGE_MS = 30 * 60_000;
const LINK_TIMEOUT_MS = 10_000;

interface RelayLinkRecord extends PrivateRelayConfiguration {
  subject: string;
}

export interface RelayLinkPorts extends RelayGrantPorts {
  fetch: typeof fetch;
  publicKey(): string | undefined;
  attestTerminal?(fields: readonly string[]): string | undefined;
  sign(fields: readonly string[]): string | undefined;
  load(): Promise<unknown>;
  remove?(): Promise<void>;
  save(record: RelayLinkRecord): Promise<void>;
  carrier(record: RelayLinkRecord, grant: RelayGrantAccess): NonNullable<RemoteRuntimeOptions['privateRelay']>;
  hostname?: string;
}

function relayOrigin(value: unknown): string {
  if (typeof value !== 'string' || value.length > 2048) throw new Error('Enter a Po Cloud HTTPS address.');
  const url = URL.parse(value.trim());
  if (!url) throw new Error('Enter a Po Cloud HTTPS address.');
  if (url.protocol !== 'https:' || url.username || url.password || url.pathname !== '/' || url.search || url.hash)
    throw new Error('Enter the Po Cloud HTTPS origin without a path.');
  return url.origin;
}

function linkObject(value: unknown): Record<string, unknown> {
  if (typeof value !== 'object' || value === null || Array.isArray(value))
    throw new Error('Po Cloud returned an invalid link response.');
  return value as Record<string, unknown>;
}

async function linkResponse(response: Response): Promise<Record<string, unknown>> {
  const reader = response.body?.getReader();
  if (reader === undefined) throw new Error('Po Cloud returned no link response.');
  const buffer = new Uint8Array(MAX_LINK_RESPONSE_BYTES);
  let offset = 0;
  try {
    for (;;) {
      const chunk = await reader.read();
      if (chunk.done) break;
      if (chunk.value.byteLength > buffer.byteLength - offset) throw new Error('Po Cloud link response was too large.');
      buffer.set(chunk.value, offset);
      offset += chunk.value.byteLength;
    }
  } finally {
    await reader.cancel();
    reader.releaseLock();
  }
  try {
    return linkObject(JSON.parse(new TextDecoder().decode(buffer.subarray(0, offset))) as unknown);
  } catch {
    throw new Error('Po Cloud returned an invalid link response.');
  }
}

/** Browser approval links carry only the user code, never the host's device code or relay join capability. */
export async function createPrivateRelayLink(ports: RelayLinkPorts) {
  const now = ports.now ?? Date.now;
  const hostName = (publicKey: string) => {
    const digest = cliHost.hostCrypto.sha256Sync?.(new TextEncoder().encode(publicKey));
    if (!digest) throw new Error('SHA-256 is unavailable.');
    return `relay-${Base64Url.encode(digest)}`;
  };
  const isCurrent = (approval: { host: string; expiresAt: number }) => {
    const key = ports.publicKey();
    return key && hostName(key) === approval.host && approval.expiresAt > now();
  };
  const raw = await ports.load();
  let linked: RelayLinkRecord | undefined;
  if (raw !== undefined) {
    const { origin, org, host, capability, subject } = linkObject(raw);
    if (
      typeof org !== 'string' ||
      typeof host !== 'string' ||
      typeof capability !== 'string' ||
      typeof subject !== 'string' ||
      subject.length < 1 ||
      subject.length > 128
    )
      throw new Error('Invalid saved Po Cloud relay link.');
    privateRelayRoute(org, host);
    privateRelayCapabilityHash(capability);
    linked = { origin: relayOrigin(origin), org, host, capability, subject };
  }
  /**
   * Which link this is: Cloud, team, host, account and the capability's hash, hashed again. The capability is made
   * fresh for every link, so unlinking and linking again is a new link, even to the same account. Undefined while unlinked.
   */
  const binding = () => {
    if (!linked) return undefined;
    const payload = JSON.stringify([
      linked.origin,
      linked.org,
      linked.host,
      linked.subject,
      privateRelayCapabilityHash(linked.capability),
    ]);
    const digest = cliHost.hostCrypto.sha256Sync?.(new TextEncoder().encode(payload));
    if (!digest) throw new Error('SHA-256 is unavailable.');
    return Hex.encode(digest);
  };
  const attest = ports.attestTerminal?.bind(ports);
  const grant = await createPrivateRelayGrant(
    attest
      ? {
          ...ports,
          deliverTerminal: async (notice) => {
            const key = ports.publicKey();
            if (!key || hostName(key) !== notice.host || relayOrigin(notice.origin) !== notice.origin) return false;
            return deliverRelayTerminal(notice, attest);
          },
        }
      : ports,
    binding,
    () => linked,
  );
  let running = false;
  let pending:
    | {
        origin: string;
        host: string;
        deviceCode: string;
        url: string;
        userCode: string;
        expiresAt: number;
      }
    | undefined;
  const post = async (url: string, body: object) => {
    try {
      return await ports.fetch(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body: JSON.stringify(body),
        credentials: 'omit',
        redirect: 'error',
        signal: AbortSignal.timeout(LINK_TIMEOUT_MS),
      });
    } catch {
      throw new Error('Po Cloud could not be reached. Check the address and try again.');
    }
  };
  return {
    state: () =>
      linked
        ? { origin: linked.origin, org: linked.org, host: linked.host, subject: linked.subject, linked: true as const }
        : { linked: false as const },
    verifiedReview() {
      const key = ports.publicKey();
      if (running || (pending && isCurrent(pending)) || !linked || !key || hostName(key) !== linked.host)
        return undefined;
      return { account: linked.subject, team: linked.org, computer: linked.host };
    },
    binding,
    grant,
    carrier() {
      const key = ports.publicKey();
      if (running || !linked || !key || hostName(key) !== linked.host)
        throw new Error('Link this computer to Po Cloud before turning on the relay.');
      if (!grant.snapshot().enabled) throw new Error('Review session access before turning on the relay.');
      return ports.carrier(linked, grant);
    },
    async unlink() {
      if (running || !ports.remove) throw new Error('Cannot unlink right now.');
      running = true;
      try {
        await grant.stop();
        await ports.remove();
        linked = undefined;
        pending = undefined;
      } finally {
        running = false;
      }
    },
    async start(value: unknown, name?: unknown) {
      if (name !== undefined && (typeof name !== 'string' || !hostDisplayName(name)))
        throw new Error('Invalid host name.');
      if (running) throw new Error('Po Cloud link is already in progress.');
      const origin = relayOrigin(value);
      const publicKey = ports.publicKey();
      if (!publicKey) throw new Error('The computer signing key is not ready. Try again shortly.');
      const host = hostName(publicKey);
      // The local owner can select another Cloud. A failed link leaves the saved one intact.
      if (
        name === undefined &&
        pending &&
        pending.host === host &&
        pending.origin === origin &&
        pending.expiresAt > now()
      )
        return {
          url: pending.url,
          userCode: pending.userCode,
          expiresAt: pending.expiresAt,
        };
      pending = undefined;
      running = true;
      try {
        const response = await post(`${origin}${DEVICE_CODE_PATH}`, {
          client_id: RELAY_CLIENT_ID,
          hostId: host,
          publicKey,
          label: hostDisplayName(typeof name === 'string' ? name : (ports.hostname ?? '')) ?? 'Po computer',
        });
        if (!response.ok) {
          await response.body?.cancel();
          throw new Error('This Po Cloud site could not start a relay link.');
        }
        const {
          device_code: deviceCode,
          user_code: userCode,
          verification_uri_complete: approvalUrl,
          expires_in: expiresIn,
        } = await linkResponse(response);
        if (
          typeof deviceCode !== 'string' ||
          !DEVICE_CODE.test(deviceCode) ||
          typeof userCode !== 'string' ||
          !USER_CODE.test(userCode) ||
          typeof approvalUrl !== 'string' ||
          typeof expiresIn !== 'number' ||
          !Number.isSafeInteger(expiresIn) ||
          expiresIn <= 0 ||
          expiresIn * 1000 > MAX_LINK_AGE_MS
        )
          throw new Error('Po Cloud returned an invalid link request.');
        const url = URL.parse(approvalUrl);
        if (
          url?.origin !== origin ||
          url.username ||
          url.password ||
          url.hash ||
          url.href !== origin + '/api/owner/device?user_code=' + userCode
        )
          throw new Error('Po Cloud returned an unexpected approval address.');
        const expiresAt = now() + expiresIn * 1000;
        pending = {
          origin,
          host,
          deviceCode,
          url: url.href,
          userCode,
          expiresAt,
        };
        return { url: url.href, userCode, expiresAt };
      } finally {
        running = false;
      }
    },
    async finish() {
      if (running) throw new Error('Po Cloud link is already in progress.');
      const current = pending;
      if (!current || !isCurrent(current)) throw new Error('Start a new Po Cloud link. The previous link expired.');
      const { origin, host, deviceCode } = current;
      const signature = ports.sign([origin, deviceCode]);
      if (!signature) throw new Error('The computer signing key is not ready. Try again shortly.');
      running = true;
      pending = undefined;
      try {
        const response = await post(`${origin}${FINISH_PATH}`, {
          device_code: deviceCode,
          signature,
        });
        if (!response.ok) {
          const { error } = await linkResponse(response).catch(() => ({
            error: undefined,
          }));
          if (response.status === 400 && typeof error === 'string' && PENDING.has(error)) {
            // Pending is not a completed write, so the user can check again after approving.
            pending = current;
            return 'pending' as const;
          }
          throw new Error('Po Cloud did not approve the link. Start a new link.');
        }
        const { org, hostId, subject } = await linkResponse(response);
        if (
          typeof org !== 'string' ||
          hostId !== host ||
          typeof subject !== 'string' ||
          !subject ||
          subject.length > 128
        )
          throw new Error('Po Cloud returned an invalid approved link.');
        if (!isCurrent(current)) throw new Error('Start a new Po Cloud link. The approval is stale.');
        privateRelayRoute(org, host);
        const record = {
          origin,
          org,
          host,
          subject,
          capability: Base64Url.encode(cliHost.hostCrypto.randomBytes(32)),
        };
        if (linked) await grant.stop();
        await ports.save(record);
        linked = record;
        return 'linked' as const;
      } finally {
        running = false;
      }
    },
  };
}
