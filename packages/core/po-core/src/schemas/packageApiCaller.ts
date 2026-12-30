/** Trusted caller headers written only by the cockpit-to-session proxy. */
export const PO_API_CALLER_LOCALITY_HEADER = 'x-po-api-caller-locality';
export const PO_API_CALLER_DEVICE_ID_HEADER = 'x-po-api-caller-device-id';
export const PO_API_CALLER_STEP_UP_HEADER = 'x-po-api-caller-step-up';
/** Set only after destination verification, never accepted from an untrusted proxy. */
export const PO_API_CALLER_FEDERATION_HEADER = 'x-po-api-caller-federation';
/**
 * What a remote caller is on this host: `owner` administers it, `member` belongs to its team and reaches only the
 * sessions they own or were given. Written by the remote runtime for every request it forwards.
 */
export const PO_API_CALLER_ACCESS_HEADER = 'x-po-api-caller-access';
/**
 * The socket peer of a request to a package's public route. The Node server always overwrites it, so a package may key
 * a rate limit on it; no client value survives.
 */
export const PO_API_PEER_ADDRESS_HEADER = 'x-po-api-peer-address';
export type { FederationCaller as PoFederationCaller } from '@agimon-ai/po-web-security/deviceProof';
const accountRelayHeader = 'x-po-api-caller-account-relay';
export const PO_API_CALLER_HEADERS = [
  accountRelayHeader,
  PO_API_CALLER_LOCALITY_HEADER,
  PO_API_CALLER_DEVICE_ID_HEADER,
  PO_API_CALLER_STEP_UP_HEADER,
  PO_API_CALLER_FEDERATION_HEADER,
  PO_API_CALLER_ACCESS_HEADER,
  // Reserved transport stamps: never forward client-supplied voice authority.
  'x-po-voice-actor',
] as const;

export type PoApiCallerStepUp = 'not-required' | 'verified' | 'unavailable';
export type PoApiCallerAccess = 'owner' | 'member';
type VerifiedCaller = import('@agimon-ai/po-web-security/deviceProof').FederationCaller & { orgIncarnation?: number };
export type PoApiCaller = (
  | { locality: 'local'; stepUp: 'not-required' }
  | { locality: 'remote'; deviceId: string; stepUp: PoApiCallerStepUp; access?: PoApiCallerAccess }
) &
  Partial<VerifiedCaller> & { accountRelay?: AccountRelayPrincipal };

/** A single admission. Its authority is always resolved against live host state. */
export interface AccountRelayPrincipal {
  readonly protocolVersion: 1;
  readonly issuer: string;
  readonly subject: string;
  readonly org: string;
  readonly hostId: string;
  readonly enrollmentGeneration: string;
  readonly linkBinding: string;
  readonly deviceAdmissionId: string;
  readonly grantEpoch: string;
}

export interface AccountRelayScope {
  readonly workspaces: readonly { workspaceId: string; sessionIds: readonly string[] }[];
  readonly view: boolean;
  readonly send: boolean;
  readonly start: boolean;
  readonly reviewApprovals: boolean;
}

export type AccountRelayTerminalReason =
  | 'host_stopped'
  | 'device_disconnected'
  | 'grant_revoked'
  | 'membership_revoked'
  | 'relinked'
  | 'protocol_incompatible';

/** Selection is an upper bound. Callers must separately enforce current membership and session ACLs. */
export function accountRelayAllows(
  scope: AccountRelayScope | undefined,
  action: 'view' | 'send' | 'start' | 'reviewApprovals',
  workspaceId: string,
  sessionId?: string,
): boolean {
  if (!workspaceId || scope?.view !== true || scope[action] !== true) return false;
  const selected = scope.workspaces.find((workspace) => workspace.workspaceId === workspaceId);
  if (!selected) return false;
  if (action === 'start') return sessionId === undefined;
  return !!sessionId && selected.sessionIds.includes(sessionId);
}

function relayPrincipal(raw: string): AccountRelayPrincipal | undefined {
  try {
    const value = JSON.parse(raw) as AccountRelayPrincipal;
    const fields = [
      'issuer',
      'subject',
      'org',
      'hostId',
      'enrollmentGeneration',
      'linkBinding',
      'deviceAdmissionId',
      'grantEpoch',
    ] as const;
    if (
      value?.protocolVersion !== 1 ||
      Object.keys(value).length !== fields.length + 1 ||
      !fields.every((field) => typeof value[field] === 'string' && value[field].trim() !== '')
    )
      return undefined;
    return value;
  } catch {
    return undefined;
  }
}

function federationCallerFrom(headers: Headers): VerifiedCaller | undefined {
  const raw = headers.get(PO_API_CALLER_FEDERATION_HEADER);
  if (raw === null) return undefined;
  try {
    const value = JSON.parse(raw) as VerifiedCaller;
    if (
      typeof value.principal?.issuer !== 'string' ||
      !value.principal.issuer ||
      typeof value.principal.subject !== 'string' ||
      !value.principal.subject ||
      typeof value.org !== 'string' ||
      !value.org ||
      (value.orgIncarnation !== undefined &&
        (!Number.isSafeInteger(value.orgIncarnation) || value.orgIncarnation < 1)) ||
      typeof value.device?.keyId !== 'string' ||
      !value.device.keyId ||
      (value.via !== undefined &&
        (typeof value.via.callingHostId !== 'string' ||
          !value.via.callingHostId ||
          typeof value.via.grantId !== 'string' ||
          !value.via.grantId))
    )
      return undefined;
    return {
      principal: { issuer: value.principal.issuer, subject: value.principal.subject },
      org: value.org,
      ...(value.orgIncarnation === undefined ? {} : { orgIncarnation: value.orgIncarnation }),
      device: { keyId: value.device.keyId },
      ...(value.via ? { via: { ...value.via } } : {}),
    };
  } catch {
    return undefined;
  }
}

/** Reads the proxy-authenticated caller identity, rejecting partial or contradictory stamps. */
export function poApiCallerFrom(headers: Headers): PoApiCaller | undefined {
  const federation = federationCallerFrom(headers);
  if (headers.has(PO_API_CALLER_FEDERATION_HEADER) && !federation) return undefined;
  const locality = headers.get(PO_API_CALLER_LOCALITY_HEADER);
  const deviceId = headers.get(PO_API_CALLER_DEVICE_ID_HEADER);
  const stepUp = headers.get(PO_API_CALLER_STEP_UP_HEADER);
  const access = headers.get(PO_API_CALLER_ACCESS_HEADER);
  const stamp = headers.get(accountRelayHeader);
  if (stamp !== null) {
    const accountRelay = relayPrincipal(stamp);
    if (
      !accountRelay ||
      federation ||
      locality !== 'remote' ||
      deviceId !== accountRelay.deviceAdmissionId ||
      stepUp !== 'unavailable' ||
      access !== 'member'
    )
      return undefined;
    const { issuer, subject, org } = accountRelay;
    return { locality, deviceId, stepUp, access, accountRelay, principal: { issuer, subject }, org };
  }
  if (locality === 'local') {
    return deviceId === null && stepUp === 'not-required' && !federation && access === null
      ? { locality, stepUp }
      : undefined;
  }
  if (
    locality === 'remote' &&
    deviceId !== null &&
    deviceId !== '' &&
    (stepUp === 'not-required' || stepUp === 'verified' || stepUp === 'unavailable') &&
    (access === null || access === 'owner' || access === 'member')
  ) {
    return { locality, deviceId, stepUp, ...(access === null ? {} : { access }), ...federation };
  }
  return undefined;
}

/**
 * The person who started a session: the verified caller of a top-level create, or the parent's for a child.
 * Never read from request input. Absent for a local or unattributed start.
 */
export interface PoSessionStarter {
  readonly issuer: string;
  readonly subject: string;
  readonly org?: string;
  readonly incarnation?: number;
}

/** The starter a verified caller names; undefined when the caller carries no principal. */
export function poSessionStarterFrom(caller: PoApiCaller | undefined): PoSessionStarter | undefined {
  if (!caller?.principal) return undefined;
  return {
    issuer: caller.principal.issuer,
    subject: caller.principal.subject,
    ...(caller.orgIncarnation === undefined ? {} : { incarnation: caller.orgIncarnation }),
    ...(caller.org ? { org: caller.org } : {}),
  };
}

/** A starter read back from storage, or undefined when the value is not one. */
export function parsePoSessionStarter(value: unknown): PoSessionStarter | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const { issuer, subject, org, incarnation } = value as Record<string, unknown>;
  if (typeof issuer !== 'string' || !issuer || typeof subject !== 'string' || !subject) return undefined;
  if (org !== undefined && (typeof org !== 'string' || !org)) return undefined;
  if (
    incarnation !== undefined &&
    (!org || typeof incarnation !== 'number' || !Number.isSafeInteger(incarnation) || incarnation < 1)
  )
    return undefined;
  return {
    issuer,
    subject,
    ...(incarnation === undefined ? {} : { incarnation }),
    ...(org === undefined ? {} : { org }),
  };
}

/** Only canonical paths reach a scoped handler. Unknown operations have no default authority. */
export function accountRelayHttpRoute(
  method: string,
  path: string,
):
  | {
      action: 'view' | 'send' | 'start';
      workspaceId?: string;
      sessionId?: string;
    }
  | undefined {
  if (
    method === 'GET' &&
    /^\/api\/(?:health|directory|workspaces|session-summaries|workspace-coordination|profile-organization|relay\/permissions)$/u.test(
      path,
    )
  )
    return { action: 'view' };
  const match =
    /^\/api\/workspaces\/([A-Za-z0-9_-]{1,128})\/(history|removed|sessions)(?:\/([A-Za-z0-9_-]{1,128})(?:\/([a-z]+))?)?$/u.exec(
      path,
    );
  if (!match) return undefined;
  const [, workspaceId, collection, sessionId, operation] = match;
  if (!workspaceId) return undefined;
  if (!sessionId) {
    if (method === 'GET') return { action: 'view', workspaceId };
    if (method === 'POST' && collection === 'sessions') return { action: 'start', workspaceId };
    return undefined;
  }
  if (collection !== 'sessions') return undefined;
  if (method === 'GET' && operation === 'recovery') return { action: 'send', workspaceId, sessionId };
  if (
    method === 'GET' &&
    (!operation || ['avatar', 'file', 'attachments', 'transcript', 'summary', 'sidebar'].includes(operation))
  )
    return { action: 'view', workspaceId, sessionId };
  if (method === 'POST' && operation && ['attachments', 'submit', 'revive', 'recovery'].includes(operation))
    return { action: 'send', workspaceId, sessionId };
  return undefined;
}
