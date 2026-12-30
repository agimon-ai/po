import { t } from '@agimon-ai/po-core/native';

import { HostLinkApiUnavailable, HostLinkConfirmationNeeded } from '../../dataTypes/hostLinkErrors';
import { currentSession, stepUp, type TrustedSession } from '../deviceTrust';

const API = '/api/plugins/session-peer';
const ACTION = 'peer.link';

export interface HostLinks {
  hostId: string;
  peers: { hostId: string; url: string; urlGeneration: number }[];
}

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function origin(value: unknown): string {
  if (typeof value !== 'string') throw new Error('Invalid peer origin.');
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.origin !== value) throw new Error('Invalid peer origin.');
  return value;
}

/** The phone relays public invitations only. Each privileged call has its own device biometric ceremony. */
export function createHostLinkBroker(
  deps: {
    session: (hostUUID: string) => TrustedSession | undefined;
    stepUp: typeof stepUp;
  } = { session: currentSession, stepUp },
) {
  const session = (hostUUID: string) => {
    const active = deps.session(hostUUID);
    if (!active || active.hostId !== hostUUID)
      throw new Error(t('native.hostLinks.reconnect', 'Reconnect this paired host first.'));
    return active;
  };
  const request = async (
    hostUUID: string,
    path: string,
    body?: unknown,
    signal?: AbortSignal,
    privileged = false,
    validate?: () => void,
  ): Promise<Record<string, unknown>> => {
    signal?.throwIfAborted();
    const active = session(hostUUID);
    const headers: [string, string][] = [['content-type', 'application/json']];
    if (privileged) headers.push(['x-po-assertion', await deps.stepUp(ACTION, signal, hostUUID)]);
    signal?.throwIfAborted();
    validate?.();
    if (session(hostUUID) !== active)
      throw new Error(t('native.hostLinks.changed', 'The paired host connection changed. Start again.'));
    const response = await active.sealed({
      method: body === undefined ? 'GET' : 'POST',
      target: `${API}${path}`,
      headers,
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    signal?.throwIfAborted();
    if (response.status === 404) throw new HostLinkApiUnavailable({ phoneUUID: hostUUID });
    const result: unknown = await response.json();
    if (!response.ok || !record(result))
      throw new Error(t('native.hostLinks.requestFailed', 'The host link request failed.'));
    return result;
  };
  const links = async (hostUUID: string, signal?: AbortSignal): Promise<HostLinks> => {
    const result = await request(hostUUID, '/links', undefined, signal);
    if (typeof result.hostId !== 'string' || !result.hostId || !Array.isArray(result.peers))
      throw new Error('Invalid host links response.');
    return {
      hostId: result.hostId,
      peers: result.peers.map((peer: unknown) => {
        if (
          !record(peer) ||
          typeof peer.hostId !== 'string' ||
          !peer.hostId ||
          !Number.isSafeInteger(peer.urlGeneration) ||
          Number(peer.urlGeneration) < 0
        )
          throw new Error('Invalid peer response.');
        return { hostId: peer.hostId, url: origin(peer.url), urlGeneration: Number(peer.urlGeneration) };
      }),
    };
  };
  const pair = async (first: string, second: string, signal?: AbortSignal) => {
    if (first === second) throw new Error(t('native.hostLinks.chooseTwo', 'Choose two different paired hosts.'));
    const a = await links(first, signal);
    const b = await links(second, signal);
    if (a.hostId === b.hostId) throw new Error('A host cannot link itself.');
    return [a, b] as const;
  };
  // Prepared invitations are ephemeral capabilities bound to these exact sealed sessions.
  const pending = new WeakMap<
    object,
    {
      first: string;
      second: string;
      a: HostLinks;
      b: HostLinks;
      firstSession: TrustedSession;
      secondSession: TrustedSession;
    }
  >();
  const prepare = async (first: string, second: string, signal?: AbortSignal) => {
    const firstSession = session(first);
    const secondSession = session(second);
    const [a, b] = await pair(first, second, signal);
    const value = await request(first, '/link/prepare', {}, signal, true);
    if (
      typeof value.inviteId !== 'string' ||
      !value.inviteId ||
      value.hostId !== a.hostId ||
      typeof value.ecdhPublicKey !== 'string' ||
      !/^[A-Za-z0-9_-]{87}$/u.test(value.ecdhPublicKey) ||
      !Number.isSafeInteger(value.expiresAt) ||
      Number(value.expiresAt) <= Date.now()
    )
      throw new Error(t('native.hostLinks.inviteInvalid', 'The link invitation is invalid or expired.'));
    const invite = Object.freeze({
      inviteId: value.inviteId,
      hostId: a.hostId,
      url: origin(value.url),
      ecdhPublicKey: value.ecdhPublicKey,
      expiresAt: Number(value.expiresAt),
    });
    if (session(first) !== firstSession || session(second) !== secondSession)
      throw new Error(t('native.hostLinks.changed', 'The paired host connection changed. Start again.'));
    pending.set(invite, { first, second, a, b, firstSession, secondSession });
    return invite;
  };
  const accept = async (invite: Awaited<ReturnType<typeof prepare>>, signal?: AbortSignal): Promise<void> => {
    const prepared = pending.get(invite);
    // Consume before awaiting, including failure: duplicate taps can never accept twice.
    pending.delete(invite);
    if (!prepared) throw new Error(t('native.hostLinks.startNew', 'Start a new link invitation.'));
    const { first, second, a, b, firstSession, secondSession } = prepared;
    signal?.throwIfAborted();
    if (invite.expiresAt <= Date.now())
      throw new Error(
        t('native.hostsRoute.inviteExpired', 'The link invitation expired. Start again to confirm both hosts.'),
      );
    if (session(first) !== firstSession || session(second) !== secondSession)
      throw new Error(t('native.hostLinks.changed', 'The paired host connection changed. Start again.'));
    let sent = false;
    let accepted: Record<string, unknown>;
    try {
      accepted = await request(second, '/link/accept', { invite }, signal, true, () => {
        if (invite.expiresAt <= Date.now())
          throw new Error(
            t('native.hostsRoute.inviteExpired', 'The link invitation expired. Start again to confirm both hosts.'),
          );
        if (session(first) !== firstSession || session(second) !== secondSession)
          throw new Error(t('native.hostLinks.changed', 'The paired host connection changed. Start again.'));
        sent = true;
      });
    } catch (error) {
      if (
        !sent &&
        !signal?.aborted &&
        invite.expiresAt > Date.now() &&
        deps.session(first) === firstSession &&
        deps.session(second) === secondSession
      ) {
        // No accept was sent. A denied device ceremony can be retried by a new explicit B action.
        pending.set(invite, prepared);
        throw new HostLinkConfirmationNeeded({
          message:
            error instanceof Error
              ? error.message
              : t('native.hostLinks.notApproved', 'Device confirmation was not approved.'),
        });
      }
      throw error;
    }
    if (accepted.linked !== true)
      throw new Error(t('native.hostLinks.secondNotConfirmed', 'The second host did not confirm the link.'));
    const [afterA, afterB] = await pair(first, second, signal);
    if (
      afterA.hostId !== a.hostId ||
      afterB.hostId !== b.hostId ||
      !afterA.peers.some((peer) => peer.hostId === b.hostId) ||
      !afterB.peers.some((peer) => peer.hostId === a.hostId)
    )
      throw new Error(
        t('native.hostLinks.bothNotConfirmed', 'Both hosts have not confirmed the link. Refresh before trying again.'),
      );
  };
  return {
    links,
    prepare,
    accept,
    discard(invite: object) {
      pending.delete(invite);
    },
    async link(first: string, second: string, signal?: AbortSignal): Promise<void> {
      await accept(await prepare(first, second, signal), signal);
    },
    async unlink(hostUUID: string, remotePeerHostId: string, signal?: AbortSignal): Promise<void> {
      if (!remotePeerHostId) throw new Error('A peer identity is required.');
      const result = await request(hostUUID, '/link/unlink', { hostId: remotePeerHostId }, signal, true);
      if (result.unlinked !== true)
        throw new Error(t('native.hostLinks.unlinkNotConfirmed', 'The host did not confirm unlinking.'));
    },
    async repair(first: string, second: string, signal?: AbortSignal): Promise<boolean> {
      const [a, b] = await pair(first, second, signal);
      if (!a.peers.some((peer) => peer.hostId === b.hostId) || !b.peers.some((peer) => peer.hostId === a.hostId))
        return false;
      // Origins are hints only. Host-side sealed peer authentication decides whether to rebind.
      const aOrigin = origin(session(first).origin);
      const bOrigin = origin(session(second).origin);
      const left = await request(first, '/link/hint', { hostId: b.hostId, url: bOrigin }, signal);
      const right = await request(second, '/link/hint', { hostId: a.hostId, url: aOrigin }, signal);
      return left.rebound === true && right.rebound === true;
    },
  };
}
