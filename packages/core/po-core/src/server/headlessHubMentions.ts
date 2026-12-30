import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';

import type {
  PoHubCreatorQuery,
  PoHubCreatorResolution,
  PoHubDormantSession,
  PoHubSessionApiRequest,
  PoHubSessionCreateRequest,
  PoHubSessionMentions,
  PoSessionMention,
  PoHubSessionReservations,
} from '../exports/hubChannel';
import { poHubCreatorPersonKey } from '../exports/hubChannel';
import type { PoSessionStarter } from '../exports/packageApi';
import type { PoApiMount } from '../exports/packageApi';
import { requirePath } from '../services/platformFiles/path';
import { AUTHORIZATION_HEADER, MAX_SESSION_MENTIONS } from './headlessHubHelpers';
import { createHubSession } from './headlessHubLifecycle';
import type { HeadlessHubState } from './headlessHubState';

export function createHubMentions(
  hub: HeadlessHubState,
): Pick<
  HeadlessHubState,
  | 'mentionsOf'
  | 'addMention'
  | 'persistMentions'
  | 'mentionTarget'
  | 'mentionService'
  | 'hubAuthenticated'
  | 'reservationsFor'
  | 'createInWorkspace'
  | 'resolveCreator'
> {
  const { announceCommunicationReady, belongs, mentions, options, reportChannelCleanupFailure, sessions, workspaces } =
    hub;
  const mentionsOf = (owner: string): { active: Set<string>; expired: Set<string> } => {
    let state = mentions.get(owner);
    if (state === undefined) mentions.set(owner, (state = { active: new Set<string>(), expired: new Set<string>() }));
    return state;
  };
  /** Moves `id` to the newest end of a list and drops the oldest entry past the cap. */
  const addMention = (list: Set<string>, id: string): void => {
    list.delete(id);
    list.add(id);
    if (list.size > MAX_SESSION_MENTIONS) list.delete(list.values().next().value!);
  };
  /** Best effort: when the write fails, the change holds until this server stops. */
  const persistMentions = (owner: string): void => {
    const session = sessions.get(owner);
    const runtime = session?.host.runtime;
    if (typeof runtime?.updateSessionMetadata !== 'function') return;
    const state = mentions.get(owner);
    const value = { active: [...(state?.active ?? [])], expired: [...(state?.expired ?? [])] };
    void runtime
      .updateSessionMetadata({ mentions: value })
      .catch((error: unknown) => reportChannelCleanupFailure(`Session mentions could not be saved: ${String(error)}`));
  };
  const mentionTarget = (id: string, dormant: readonly PoHubDormantSession[]): PoSessionMention | undefined => {
    const live = sessions.get(id);
    if (live !== undefined)
      return {
        sessionId: id,
        name: live.name,
        ...(live.workspaceId === undefined ? {} : { workspaceId: live.workspaceId }),
        live: true,
      };
    const stopped = dormant.find((entry) => entry.sessionId === id);
    return stopped === undefined
      ? undefined
      : { sessionId: id, name: stopped.name, workspaceId: stopped.workspaceId, live: false };
  };
  const mentionService: PoHubSessionMentions = {
    list(owner) {
      const state = mentions.get(owner);
      const dormant = options.dormantSessions?.() ?? [];
      const described = (ids: Set<string> | undefined): PoSessionMention[] =>
        [...(ids ?? [])].flatMap((id) => mentionTarget(id, dormant) ?? []);
      return { active: described(state?.active), expired: described(state?.expired) };
    },
    expire(owner) {
      const state = mentions.get(owner);
      if (state === undefined || state.active.size === 0) return;
      for (const id of state.active) addMention(state.expired, id);
      state.active.clear();
      persistMentions(owner);
    },
    restore(owner, target) {
      const state = mentions.get(owner);
      if (state?.expired.has(target) !== true || mentionTarget(target, options.dormantSessions?.() ?? []) === undefined)
        return false;
      state.expired.delete(target);
      addMention(state.active, target);
      persistMentions(owner);
      announceCommunicationReady(owner);
      return true;
    },
  };
  /**
   * Hub-owned calls carry the hub credential, so a session API can tell them from a
   * browser call it must not trust. Browser traffic reaches a session API through
   * requestApi instead, and keeps the headers its caller sent.
   */
  const hubAuthenticated = (request: PoHubSessionApiRequest): PoHubSessionApiRequest => {
    const token = options.hubToken?.();
    const headers = new Headers(request.headers);
    headers.delete('x-po-voice-actor');
    if (request.voiceAuthority && headers.has(AUTHORIZATION_HEADER))
      return { ...request, headers, voiceAuthority: undefined };
    if (token && !headers.has(AUTHORIZATION_HEADER)) headers.set(AUTHORIZATION_HEADER, 'Bearer ' + token);
    return { ...request, headers };
  };

  const reservationsFor = (mount: PoApiMount): PoHubSessionReservations | undefined => {
    const reservations = options.sessionReservations;
    if (!reservations) return undefined;
    const check = (parentId: string): void => {
      const parent = sessions.get(parentId);
      if (!parent || !belongs(mount, parent)) throw new Error('Parent session is outside this mount.');
    };
    return {
      read: (id, parentId) => {
        check(parentId);
        return reservations.read(id, parentId);
      },
      prepare: (id, parentId, cwd) => {
        check(parentId);
        return reservations.prepare(id, parentId, cwd);
      },
      complete: (id, parentId) => {
        check(parentId);
        return reservations.complete(id, parentId);
      },
    };
  };
  const createInWorkspace = (request: PoHubSessionCreateRequest & { workspaceId: string }) => {
    if (request.parentSessionId !== undefined || request.reservationId !== undefined)
      throw new Error('Explicit workspace placement requires a new top-level session.');
    const workspace = workspaces.get(request.workspaceId);
    if (!workspace || workspace.available === false) throw new Error('The session workspace is unavailable.');
    if (workspace.kind === 'session' && requirePath(options.platform.path).resolve(request.cwd) === workspace.root)
      throw new Error('Create a workspace-free session to allocate its working folder.');
    const { workspaceId, ...creation } = request;
    return createHubSession(options, creation, { workspaceId });
  };
  /** Host-only creator lookup: identities and profiles are compared here and never returned. */
  const resolveCreator = async (query: PoHubCreatorQuery): Promise<PoHubCreatorResolution | undefined> => {
    const { workspaceId, creatorSessionId, profile, personKey } = query;
    const sameAs = async (starter: PoSessionStarter | undefined) =>
      !!creatorSessionId &&
      !!personKey &&
      !!starter &&
      (await poHubCreatorPersonKey(creatorSessionId, starter)) === personKey;
    const dormant = options.dormantSessions?.() ?? [];
    if (creatorSessionId !== undefined) {
      const live = sessions.get(creatorSessionId);
      if (live !== undefined)
        return live.workspaceId === workspaceId && (!personKey || (await sameAs(live.startedBy)))
          ? { sessionId: live.id, live: true, match: 'creator' }
          : undefined;
      const asleep = dormant.find((entry) => entry.sessionId === creatorSessionId);
      if (asleep !== undefined)
        return asleep.workspaceId === workspaceId && (!personKey || (await sameAs(asleep.startedBy)))
          ? { sessionId: asleep.sessionId, live: false, match: 'creator' }
          : undefined;
    }
    // The creator is gone. A stand-in needs the profile it applied and a verified person, else the launch is top-level.
    if (!profile || !personKey || !creatorSessionId) return undefined;
    // Newest first; the id breaks a tie so one answer is repeatable.
    const newest = <T extends { readonly id: string; readonly at: number }>(items: T[]) =>
      items.sort((a, b) => b.at - a.at || (a.id < b.id ? -1 : 1));
    const liveMatch = newest(
      [...sessions.values()]
        .filter(
          (session) =>
            session.workspaceId === workspaceId &&
            session.interaction !== 'unattended' &&
            session.startedBy !== undefined &&
            session.profile?.name === profile,
        )
        .map((session) => ({
          id: session.id,
          at: Date.parse(session.updatedAt ?? session.createdAt) || 0,
          starter: session.startedBy,
        })),
    );
    for (const candidate of liveMatch) {
      if (await sameAs(candidate.starter)) return { sessionId: candidate.id, live: true, match: 'profile' };
    }
    if (!options.readSavedSelection) return undefined;
    let updated: ReadonlyMap<string, number>;
    try {
      updated = new Map(
        (await options.platform.sessions.list(BACKGROUND_CONTEXT)).map((entry) => [entry.sessionId, entry.updatedAt]),
      );
    } catch {
      return undefined;
    }
    const candidates = newest(
      dormant
        .filter(
          (entry) =>
            entry.workspaceId === workspaceId &&
            entry.interaction !== 'unattended' &&
            !sessions.has(entry.sessionId) &&
            entry.startedBy !== undefined,
        )
        .map((entry) => ({
          id: entry.sessionId,
          at: Number(updated.get(entry.sessionId) ?? 0),
          starter: entry.startedBy,
        })),
    );
    for (const candidate of candidates) {
      if (!(await sameAs(candidate.starter))) continue;
      try {
        if ((await options.readSavedSelection(options.platform.sessions, candidate.id))?.profile === profile)
          return { sessionId: candidate.id, live: false, match: 'profile' };
      } catch (error) {
        reportChannelCleanupFailure(`Session '${candidate.id}' saved selection could not be read: ${String(error)}`);
      }
    }
    return undefined;
  };
  return {
    mentionsOf,
    addMention,
    persistMentions,
    mentionTarget,
    mentionService,
    hubAuthenticated,
    reservationsFor,
    createInWorkspace,
    resolveCreator,
  };
}
