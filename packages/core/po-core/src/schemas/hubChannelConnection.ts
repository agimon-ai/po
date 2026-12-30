import type { HumanActor } from './humanIdentity';

export interface PoHubMediaIdentity {
  /** Canonical host-verified principal key, including organization incarnation. */
  readonly verifiedPrincipal: string;
  readonly originHostId: string;
}

export interface PoHubMediaRegistration extends PoHubMediaIdentity {
  /** Original host object only. Recheck for the work session on every use. */
  readonly desktopVoiceSignal?: (this: PoHubMediaRegistration, sessionId: string) => AbortSignal | undefined;
  /** Host-only, session-bound and rechecked at use. Not copied onto the wire. */
  readonly authorizeSessionOwner?: () => Promise<boolean>;
  readonly registrationId: string;
  readonly registrationGeneration: number;
  readonly logicalDeviceId: string;
  readonly instanceId: string;
  readonly hubConnectionId: string;
  readonly mediaConnectionId: string;
}

/** Only pass a host actor for a positively attested owner. */
export function poHubMediaIdentity(
  actor: HumanActor | undefined,
  originHostId: string,
): PoHubMediaIdentity | undefined {
  if (!originHostId || !actor) return undefined;
  if (actor.kind === 'host') return { originHostId, verifiedPrincipal: JSON.stringify(['host_owner', originHostId]) };
  if (
    !actor.issuer ||
    !actor.subject ||
    !Number.isSafeInteger(actor.orgIncarnation) ||
    !actor.orgIncarnation ||
    actor.orgIncarnation < 1
  )
    return undefined;
  return {
    originHostId,
    verifiedPrincipal: JSON.stringify(['member', actor.issuer, actor.subject, actor.org ?? null, actor.orgIncarnation]),
  };
}

export function poHubMediaScopeKey(registration: PoHubMediaRegistration): string {
  return JSON.stringify([
    registration.verifiedPrincipal,
    registration.originHostId,
    registration.logicalDeviceId,
    registration.registrationId,
  ]);
}

export interface PoHubChannelConnection {
  readonly mediaRegistration?: PoHubMediaRegistration;
  /** Positive host proof, independent of default host access and self-reported metadata. */
  hostOwnerVerified?: boolean;
  interactiveChannel?: 'web' | 'phone';
  /** Self-reported device metadata from protocol admission. */
  client?: import('./clientMetadata').PoClientMetadata;
  connectionId: string;
  /** Host-verified native renderer proof, never copied from a channel payload. */
  desktopAuthorized?: boolean;
  /** Live session authorization evaluated by the host, never a client frame. */
  computerUseAuthorized?: boolean;
  /** Transport-verified human caller for this connection; never supplied by a client frame. */
  humanActor?: HumanActor;
  /** Host-evaluated interact check for the named session id on this connection. */
  canInteract?: (sessionId: string) => boolean;
  /** Host directory snapshot for this connection. Recheck before revival; grants no live media access. */
  interactableDormantSessions?: () => readonly { sessionId: string; workspaceId: string; name: string }[];
  /** True when this connection is authenticated as the host owner. */
  isHostOwner?: boolean;
}
