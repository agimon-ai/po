import { destinationFromActivityUrl, destinationToActivityUrl } from '@agimon-ai/po-contract/destination';

export type SessionTapRefKind = 'question' | 'approval' | 'feedback' | 'idle-feedback' | 'message' | (string & {});

export interface SessionTapTarget {
  hostRef: string;
  sessionId: string;
  refKind?: SessionTapRefKind;
  refId?: string;
  /** The exact request revision the person chose; a different live revision is reported, never substituted. */
  refRevision?: number;
  /** Open the request itself instead of looking for its card in the transcript. Opening never answers it. */
  directReview?: true;
  eventKey?: string;
}

const REF_KIND_PATTERN = /^[a-z][a-z0-9_-]{0,63}$/u;

function isCleanToken(value: unknown, maxLength: number): value is string {
  return (
    typeof value === 'string' &&
    value.length > 0 &&
    value.length <= maxLength &&
    !Array.from(value).some((character) => character.charCodeAt(0) < 32 || character.charCodeAt(0) === 127)
  );
}

/** Push and Live Activity taps must resolve through the app's bound, known hosts. */
export function trustedSessionTap(target: unknown, hasHost: (id: string) => boolean): SessionTapTarget | undefined {
  if (!target || typeof target !== 'object' || Array.isArray(target)) return undefined;
  const { hostRef, sessionId, refKind, refId, refRevision, directReview, eventKey } = target as Record<string, unknown>;
  if (
    typeof hostRef !== 'string' ||
    !/^[A-Za-z0-9][A-Za-z0-9_-]{0,127}$/u.test(hostRef) ||
    !isCleanToken(sessionId, 512) ||
    !hasHost(hostRef)
  )
    return undefined;
  const validRefKind =
    typeof refKind === 'string' && REF_KIND_PATTERN.test(refKind) ? (refKind as SessionTapRefKind) : undefined;
  const validRefId = validRefKind && isCleanToken(refId, 256) ? refId : undefined;
  if (refKind === 'question' && !validRefId?.trim()) return undefined;
  const validRevision =
    validRefId && typeof refRevision === 'number' && Number.isSafeInteger(refRevision) && refRevision > 0
      ? refRevision
      : undefined;
  // A direct review names one exact request. Without that it must not fall back to a looser lookup.
  if (directReview === true && (validRevision === undefined || (refKind !== 'approval' && refKind !== 'feedback')))
    return undefined;
  const validEventKey = isCleanToken(eventKey, 320) ? eventKey : undefined;
  return {
    hostRef,
    sessionId,
    ...(validRefKind && validRefId ? { refKind: validRefKind, refId: validRefId } : {}),
    ...(validRevision === undefined ? {} : { refRevision: validRevision }),
    ...(directReview === true ? { directReview } : {}),
    ...(validEventKey ? { eventKey: validEventKey } : {}),
  };
}

/** Detached sessions receive their current dialog on attach. Never substitute another live dialog. */
export function canRouteSessionTap(
  tap: SessionTapTarget,
  origin: { status: string; admissionLost?: boolean } | undefined,
  targetHost: string | undefined,
  entry: { canInteract?: boolean; attach: string } | undefined,
  dialogId?: string,
): boolean {
  if (!origin || origin.admissionLost || origin.status === 'update_required') return false;
  if (targetHost !== undefined && targetHost !== tap.hostRef) return false;
  if (!entry) return origin.status !== 'connected';
  if (entry.canInteract === false || entry.attach === 'refused') return false;
  if (tap.refKind !== 'question') return true;
  return dialogId === undefined ? entry.attach !== 'attached' : dialogId === tap.refId;
}

export function sessionActivityURL(target: SessionTapTarget): string {
  return destinationToActivityUrl({ kind: 'session', hostId: target.hostRef, sessionId: target.sessionId });
}

export function sessionActivityTarget(url: string, hasHost: (id: string) => boolean): SessionTapTarget | undefined {
  const destination = destinationFromActivityUrl(url);
  return destination && trustedSessionTap({ hostRef: destination.hostId, sessionId: destination.sessionId }, hasHost);
}
