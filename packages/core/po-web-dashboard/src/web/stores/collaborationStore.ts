import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import type {
  SessionCollaborationAddressedRef,
  SessionCollaborationDataRef,
  SessionCollaborationDeliveryRef,
  SessionCollaborationRef,
  SessionConsultRef,
} from '@agimon-ai/po-core/sessionProtocol';
import { useStore } from '@tanstack/react-store';
import { Store } from '@tanstack/store';
import { useMemo } from 'react';

import { bindComposerSubmitActor } from '../lib/composerSubmissions';
import { splitHostId } from '../lib/hostIdentity';
import { accountStore } from './accountStore';
import { createComposerRequestId } from './composerPersistence';
import { bindComposerActor } from './composerStore';
import { activeSessionId, sessionsStore } from './sessionsStore';

type Room = Awaited<ReturnType<SessionCollaborationDataRef['readRoom']>>;
type Page = Awaited<ReturnType<SessionCollaborationRef['readPeopleJournalPage']>>;
export type PeopleEvent = Page['events'][number];
interface Channel {
  sessionId: string;
  localId: string;
  node?: boolean;
  consult?: Pick<SessionConsultRef, 'consultProfileOnce' | 'cancelConsult' | 'lookupConsultReceipt'>;
  data: Pick<
    SessionCollaborationDataRef,
    'readRoom' | 'stageHumanAttachment' | 'cancelHumanAttachment' | 'readHumanAttachment'
  >;
  journal: Pick<SessionCollaborationRef, 'readPeopleJournalPage'> &
    Partial<Pick<SessionCollaborationRef, 'heartbeatPresenceLease' | 'lookupMessageWindow'>>;
  addressed?: Pick<SessionCollaborationAddressedRef, 'postHumanMessage' | 'submitArbitrated'>;
  delivery: Pick<
    SessionCollaborationDeliveryRef,
    'lookupReceipt' | 'postHumanMessage' | 'shareHumanMessageWithAssistant' | 'submitArbitrated'
  >;
}
export interface Collaboration extends Room, Channel, Page {
  refresh: () => Promise<void>;
}
// Never merge the private journal into transcript frames, plugins or traced stores.
const rooms = new Store<Record<string, Collaboration | undefined>>({});
/** No journal content crosses into the rail. */
export function useAssistantOffSessions() {
  const states = useStore(rooms);
  return useMemo(() => new Set(Object.keys(states).filter((id) => states[id]?.state === 'off')), [states]);
}
export function useRoom(id: string | null) {
  return useStore(rooms, (state) => (id ? state[id] : undefined));
}
export function currentRoom(id: string) {
  return rooms.state[id];
}
const sources = new Map<string, () => void>();
export function bindCollaboration(channel: Channel) {
  const { sessionId, data, journal } = channel;
  sources.get(sessionId)?.();
  sources.set(sessionId, dispose);
  let releaseActor: (() => void) | undefined;
  let disposed = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let request = 0;
  let leaseId: string | undefined;
  let renewAt = 0;
  const clear = () => {
    releaseActor?.();
    releaseActor = undefined;
    rooms.setState((state) => (state[sessionId]?.refresh === refresh ? { ...state, [sessionId]: undefined } : state));
  };
  async function refresh() {
    if (disposed) return;
    clearTimeout(timer);
    const version = ++request;
    try {
      const room = await data.readRoom({});
      if (disposed || request !== version) return;
      const previous = currentRoom(sessionId);
      if (
        previous?.actorId !== room.actorId ||
        previous.audienceRevision !== room.audienceRevision ||
        previous.participationRevision !== room.participationRevision
      ) {
        clear();
        bindComposerActor(sessionId, room.actorId, room.audienceRevision, room.participationRevision);
      }
      if (!room.canInteract) {
        releaseActor?.();
        releaseActor = undefined;
      }
      const { events } = await journal.readPeopleJournalPage({ limit: 100 });
      if (disposed || request !== version) return;
      if (room.canInteract) releaseActor ??= bindComposerSubmitActor(sessionId, room.actorId);
      events.sort((a, b) => a.sequence - b.sequence);
      if (
        previous?.refresh !== refresh ||
        previous.canInteract !== room.canInteract ||
        previous.state !== room.state ||
        previous.canOwnSession !== room.canOwnSession ||
        previous !== currentRoom(sessionId) ||
        previous.events.length !== events.length ||
        previous.events.at(-1)?.eventId !== events.at(-1)?.eventId
      )
        rooms.setState((state) => ({ ...state, [sessionId]: { ...channel, ...room, events, refresh } }));
      // Renew the server's 30s lease on the existing room poll, not on keystrokes.
      if (
        room.canInteract &&
        journal.heartbeatPresenceLease &&
        activeSessionId() === sessionId &&
        typeof document !== 'undefined' &&
        document.visibilityState === 'visible' &&
        document.hasFocus()
      ) {
        if (Date.now() >= renewAt) {
          renewAt = Date.now() + 15_000;
          leaseId ??= createComposerRequestId();
          void journal.heartbeatPresenceLease({ leaseId }).catch(() => undefined);
        }
      } else renewAt = 0;
    } catch {
      if (!disposed && request === version) clear();
    } finally {
      if (!disposed && request === version) timer = setTimeout(() => void refresh(), 5000);
    }
  }
  const host = splitHostId(sessionId)?.hostId ?? 'default';
  const epoch = () => sessionsStore.state.hostAuthOwnerEpochs?.[host] ?? 0;
  const initialEpoch = epoch();
  const hostWatch = sessionsStore.subscribe(() => {
    if (epoch() !== initialEpoch) dispose();
  });
  let account = accountStore.state.draftOwnerKey;
  const accountWatch = accountStore.subscribe(() => {
    const next = accountStore.state.draftOwnerKey;
    if (account !== null && account !== next) dispose();
    account = next;
  });
  void refresh();
  function dispose() {
    if (disposed) return;
    disposed = true;
    sources.delete(sessionId);
    accountWatch.unsubscribe();
    hostWatch.unsubscribe();
    clearTimeout(timer);
    clear();
  }
  return dispose;
}

type Post = Parameters<SessionCollaborationDeliveryRef['postHumanMessage']>[0];
type Address = { recipientIds?: string[]; replyTo?: string };
type Action =
  | ({ kind: 'people_only' } & Address & Pick<Post, 'message' | 'quotes' | 'stagedIds'>)
  | ({ kind: 'assistant'; message: string; targetOperationId?: string } & Address)
  | { kind: 'share'; event: PeopleEvent };
export async function deliverRoom(room: Collaboration, action: Action) {
  const { sessionId, localId, delivery, audienceRevision, participationRevision } = room;
  if (
    !room.canInteract ||
    (action.kind !== 'people_only' && room.state !== 'on') ||
    (action.kind === 'share' && action.event.actorId !== room.actorId)
  )
    return false;
  const key = { clientRequestId: createComposerRequestId(), expiresAt: Date.now() + 3600000 };
  const base = { ...key, audienceRevision, participationRevision };
  const prefix = [localId, key.clientRequestId, key.expiresAt, audienceRevision, participationRevision, action.kind];
  const addressed = room.addressed;
  const address =
    action.kind !== 'share' && (action.recipientIds?.length || action.replyTo !== undefined)
      ? {
          recipientIds: action.recipientIds ?? [],
          ...(action.replyTo === undefined ? {} : { replyTo: action.replyTo }),
        }
      : undefined;
  if (address && !addressed) return false;
  const hash = (...parts: unknown[]) =>
    sha256(
      JSON.stringify([
        ...prefix,
        ...parts,
        ...(address ? ['addressed', address.recipientIds, address.replyTo ?? null] : []),
      ]),
    );
  let send: () => ReturnType<typeof delivery.postHumanMessage>;
  if (action.kind === 'share') {
    const sourceEventId = action.event.eventId;
    const excerptDigest = sha256(action.event.body);
    const payloadDigest = hash(sourceEventId, excerptDigest);
    send = () => delivery.shareHumanMessageWithAssistant({ ...base, sourceEventId, excerptDigest, payloadDigest });
  } else if (action.kind === 'assistant') {
    const { message, targetOperationId } = action;
    const intent = targetOperationId
      ? { intent: 'steer' as const, targetOperationId }
      : { intent: 'next_run' as const };
    const payloadDigest = hash(intent.intent, targetOperationId ?? null, message, [], []);
    const request = { ...base, ...intent, payloadDigest, message, quotes: [], stagedIds: [] };
    send =
      address && addressed
        ? () => addressed.submitArbitrated({ ...request, ...address })
        : () => delivery.submitArbitrated(request);
  } else {
    const { message, stagedIds, quotes } = action;
    const payloadDigest = hash(
      message,
      stagedIds,
      quotes.map((q) => [q.sourceJournal, q.sourceEventId, q.sourceAuthorId, q.excerptDigest]),
    );
    const request = { ...base, message, stagedIds, quotes, payloadDigest };
    send =
      address && addressed
        ? () => addressed.postHumanMessage({ ...request, ...address })
        : () => delivery.postHumanMessage(request);
  }
  if (currentRoom(sessionId) !== room) return false;
  const result = await send().catch(() => delivery.lookupReceipt(key));
  if (result.status !== 'admitted') return false;
  void room.refresh();
  return true;
}

export function useTeamSession(sessionId: string | null, room: Collaboration | undefined) {
  const team = useStore(accountStore, (state) => !!(state.account?.team || state.account?.org));
  return isTeamSession(sessionId, room, team);
}

export function isTeamSession(
  sessionId: string | null,
  room: Collaboration | undefined,
  team = !!(accountStore.state.account?.team || accountStore.state.account?.org),
) {
  return (
    !!sessionId &&
    (team ||
      !!splitHostId(sessionId) ||
      (!!room && (room.actorId !== 'host:owner' || room.events.some((event) => event.actorId !== room.actorId))))
  );
}
