import * as nativeHost from '@agimon-ai/po-core/native';
import { t } from '@agimon-ai/po-core/native';
/**
 * The Activity card's view of this session's open approvals, and the person's answers.
 *
 * DESIGN PATTERNS:
 * - Session store fed by the live channel and paginated global snapshots for dormant sessions.
 * - Answers are typed global methods, not channel frames, so a refusal reaches the card that asked.
 * - The method caller lives in a store rather than a module variable, because a web plugin keeps no
 *   mutable module state and the page may reconnect.
 */
import {
  defineHostStore,
  defineSessionStore,
  parsePoApprovalPrompt,
  type WebPluginRuntime,
} from '@agimon-ai/po-core/native';
import { useCallback, useMemo, useSyncExternalStore } from 'react';

import {
  approvalActivityChannelType,
  approvalMethodService,
  type ApprovalActivityPayload,
  type ApprovalCardWire,
} from '../../../../../types/approvalActivity';
import {
  applyAnswers,
  decisionFailure,
  homeApprovals,
  homeApprovalStatus,
  isOfflineSnapshotError,
  parseApprovalActivity,
  parseEvidencePreview,
  settleAnswers,
  settleDecisionProblems,
  staleDecisionProblem,
  type ApprovalAnswers,
  type ApprovalEvidencePreview,
  type HomeApproval,
  type HomeApprovalStatus,
} from './approvalActivityModel';
import { createApprovalPresentation } from './approvalPresentation';
import { MAX_RACED_SNAPSHOT_RETRIES, captureEpochs, epochMoved, reconcileChannelCards } from './approvalReconcile';
import { approveVerified, needsDeviceCheck } from './verifiedApproval';

export interface ApprovalActivitySession {
  voiceCard?: ApprovalActivityPayload['voiceCard'];
  /** The server's cards, as last received. Read them through `applyAnswers` to include the person's answers. */
  approvals: readonly ApprovalCardWire[];
  /** Answers sent from this device that the server has not reflected yet, shown at once. */
  answers: ApprovalAnswers;
  /** The last answer the server refused, in plain words (legacy fallback). */
  error?: string;
  /** Refusals keyed by cardId so one card's error never bleeds onto another card. */
  cardErrors?: Readonly<Record<string, string>>;
  /** A transport failure, cleared when an authoritative snapshot arrives. */
  snapshotError?: string;
  /** Counts channel frames and answers, so a snapshot fetched across one never overwrites it. */
  epoch?: number;
}

export const approvalActivity = defineSessionStore<ApprovalActivitySession>({ approvals: [], answers: {} });

export function useApprovalActivity(sessionId: string | null): ApprovalActivitySession {
  const subscribe = useCallback((listener: () => void) => {
    const subscription = approvalActivity.store.subscribe(listener);
    return () => subscription.unsubscribe();
  }, []);
  return useSyncExternalStore(subscribe, () => approvalActivity.select(approvalActivity.store.state, sessionId));
}

/** The group shows only while this session itself waits; gone sessions are answered from Home. */
export const approvalActivitySource = {
  subscribe(this: void, listener: () => void) {
    const subscription = approvalActivity.store.subscribe(listener);
    const watch = () => approvalHosts.store.state.map((host) => host.presentation.subscribe(listener));
    let stops = watch();
    const stopHost = subscribeHosts(() => {
      stops.forEach((stop) => stop());
      stops = watch();
      listener();
    });
    return () => {
      subscription.unsubscribe();
      stopHost();
      stops.forEach((stop) => stop());
    };
  },
  isActive(sessionId: string | null) {
    const activity = approvalActivity.select(approvalActivity.store.state, sessionId);
    const cards = applyAnswers(activity.approvals, activity.answers);
    // The native Activity sheet covers the conversation, so a mounted prompt must not hide its group.
    return cards.length > 0;
  },
};

/** Every open card whose computer is still polled, so a removed or relinked computer's cards leave Home. */
export function polledHomeApprovals(): HomeApproval[] {
  const hosts = approvalHosts.store.state;
  return homeApprovals(approvalActivity.store.state).filter(({ sessionId }) =>
    hosts.some((host) => owns(host.runtime, sessionId)),
  );
}

export function useHomeApprovals(): HomeApproval[] {
  const read = () => approvalActivity.store.state;
  const state = useSyncExternalStore(approvalActivitySource.subscribe, read, read);
  const readHosts = () => approvalHosts.store.state;
  const hosts = useSyncExternalStore(subscribeHosts, readHosts, readHosts);
  return useMemo(polledHomeApprovals, [state, hosts]);
}

function subscribeHosts(listener: () => void) {
  const subscription = approvalHosts.store.subscribe(listener);
  return () => subscription.unsubscribe();
}

const approvalHostStatus = defineHostStore<{ connected: boolean; snapshotError?: string }>({ connected: true });

function subscribeHostStatus(listener: () => void) {
  const subscription = approvalHostStatus.store.subscribe(listener);
  return () => subscription.unsubscribe();
}

export function useHomeApprovalStatus(): HomeApprovalStatus {
  const readState = () => approvalActivity.store.state;
  const state = useSyncExternalStore(approvalActivitySource.subscribe, readState, readState);
  const readHosts = () => approvalHosts.store.state;
  const hosts = useSyncExternalStore(subscribeHosts, readHosts, readHosts);
  const readHost = () => approvalHostStatus.store.state;
  const host = useSyncExternalStore(subscribeHostStatus, readHost, readHost);
  return useMemo(
    () =>
      homeApprovalStatus(state, {
        connected: hosts.length > 0 && host.connected,
        hostSnapshotError: host.snapshotError,
      }),
    [state, hosts, host],
  );
}

function sessionSnapshotError(sessionId: string | null): string | undefined {
  if (sessionId === null) return undefined;
  return approvalHosts.store.state.find(({ runtime }) => owns(runtime, sessionId))?.snapshotError;
}

export function useApprovalSnapshotError(sessionId: string | null): string | undefined {
  const read = () => sessionSnapshotError(sessionId);
  return useSyncExternalStore(subscribeHosts, read, read);
}

/** Triggers a manual refresh across all polled computers. */
export async function refreshApprovals(): Promise<void> {
  await Promise.all(approvalHosts.store.state.map((host) => host.refresh()));
}

/** A missing or replaced runtime cannot confirm that a request has gone away. */
export async function refreshHomeRequest(sessionId: string): Promise<boolean> {
  const host = approvalHosts.store.state.find(({ runtime }) => owns(runtime, sessionId));
  if (!host) return false;
  await host.refresh();
  const current = approvalHosts.store.state.find((entry) => entry.refresh === host.refresh);
  return current !== undefined && current.snapshotError === undefined;
}

export const approvalActivityChannel = approvalActivity.channel<ApprovalActivityPayload>({
  channel: approvalActivityChannelType,
  parse: (input) => parseApprovalActivity(input, parsePoApprovalPrompt),
  reduce: (current, { approvals: incoming, voiceCard }, sessionId) => {
    // A polled computer's snapshot owns removals: a shrinking frame (an unbound or rebinding session)
    // keeps the cards it left out until the next snapshot pass confirms they are gone.
    const host = approvalHosts.store.state.find((entry) => owns(entry.runtime, sessionId));
    const { approvals, shrank } =
      host === undefined ? { approvals: incoming, shrank: false } : reconcileChannelCards(current.approvals, incoming);
    if (shrank && host !== undefined) queueMicrotask(() => void host.refresh());
    return {
      ...current,
      voiceCard:
        voiceCard && (sessionId === voiceCard.sessionId || sessionId === voiceCard.hostId + '/' + voiceCard.sessionId)
          ? voiceCard
          : undefined,
      approvals,
      answers: settleAnswers(approvals, current.answers),
      cardErrors: settleDecisionProblems(current.approvals, approvals, current.cardErrors, staleDecisionProblem(t)),
      epoch: (current.epoch ?? 0) + 1,
    };
  },
});

/** The hub bindings one computer's approvals need: its own, or another computer of the same owner. */
type ApprovalRuntime = Pick<
  WebPluginRuntime,
  'invokeServerMethod' | 'requestWithStepUp' | 'onHubConnected' | 'qualifySessionId' | 'localSessionId'
>;

/** One entry per polled computer; Home's copy also polls the owner's other computers into this one store. */
interface ApprovalHost {
  presentation: ReturnType<typeof createApprovalPresentation>;
  runtime: ApprovalRuntime;
  refresh: () => Promise<void>;
  snapshotError?: string;
}
const approvalHosts = defineHostStore<readonly ApprovalHost[]>([]);
const SNAPSHOT_INTERVAL_MS = 5_000;

/** Whether a host-qualified session id belongs to this runtime's computer. */
function owns(runtime: ApprovalRuntime, sessionId: string): boolean {
  try {
    runtime.localSessionId?.(sessionId);
    return true;
  } catch {
    // localSessionId refuses another computer's id; that is the answer, not a failure.
    return false;
  }
}

/** The phone shell's same-owner computers; it alone decides which, and older shells offer none. */
function ownComputers(): readonly { hostId: string; hostLabel?: string; runtime: ApprovalRuntime }[] {
  const shell = nativeHost as typeof nativeHost & {
    ownComputerRuntimes?: () => readonly { hostId: string; hostLabel?: string; runtime: ApprovalRuntime }[];
  };
  return shell.ownComputerRuntimes?.() ?? [];
}

export function ownComputerIds(): string[] {
  return ownComputers().map(({ hostId }) => hostId);
}

/**
 * Home's one queue: polls each named computer of the same owner that no entry polls yet, into the shared
 * store, so its cards show and answers route to it. Returns the stop.
 */
export function startOwnComputerApprovals(hostIds: readonly string[]): () => void {
  const wanted = new Set(hostIds);
  // A probe id under the computer's prefix: only that computer's runtime accepts it.
  const polled = (hostId: string) => approvalHosts.store.state.some((entry) => owns(entry.runtime, `${hostId}/probe`));
  const stops = ownComputers()
    .filter(({ hostId }) => wanted.has(hostId) && !polled(hostId))
    .map(({ runtime, hostLabel }) => startApprovalRuntime(runtime, hostLabel === undefined ? {} : { hostLabel }));
  return () => {
    for (const stop of stops) stop();
  };
}

export function approvalPresentationFor(sessionId: string) {
  return approvalHosts.store.state.find((host) => owns(host.runtime, sessionId))?.presentation;
}

/** Hydrates persisted cards even when their session plugin is not mounted. Never wakes a session. */
export function startApprovalRuntime(
  runtime: ApprovalRuntime,
  /** The computer's display name, stamped on its cards so a multi-computer Home can say where each came from. */
  { hostLabel }: { readonly hostLabel?: string } = {},
): () => void {
  const presentation = createApprovalPresentation(
    (sessionId) => approvalActivity.select(approvalActivity.store.state, sessionId),
    answerApproval,
  );
  const subscription = approvalActivity.store.subscribe(presentation.sync);
  const stopPresentation = () => {
    subscription.unsubscribe();
    presentation.dispose();
  };
  // Turn synchronous transport errors into rejections so refresh registers its run before cleanup.
  const invoke: WebPluginRuntime['invokeServerMethod'] = (call) => {
    try {
      return runtime.invokeServerMethod(call);
    } catch (error) {
      return Promise.reject(error);
    }
  };
  let stopped = false;
  let refreshing: Promise<void> | undefined;
  let requested = false;
  let racedRetries = 0;
  const refresh = (): Promise<void> => {
    requested = true;
    if (refreshing !== undefined) return refreshing;
    let run: Promise<void> | undefined;
    // Cleared in the same turn the loop ends, so a request arriving after the last pass starts a new run.
    refreshing = run = (async () => {
      try {
        while (requested && !stopped) {
          requested = false;
          try {
            const cards = new Map<string, ApprovalCardWire[]>();
            const epochs = captureEpochs(approvalActivity.store.state);
            let offset: number | null = 0;
            while (offset !== null && !stopped) {
              const reply = (await invoke({
                mount: { scope: 'host' },
                service: approvalMethodService,
                method: 'snapshot',
                input: { offset },
              })) as {
                cards: (ApprovalCardWire & { sessionId: string })[];
                nextOffset: number | null;
              };
              if (stopped || refreshing !== run) return;
              if (
                !Array.isArray(reply.cards) ||
                (reply.nextOffset !== null && (!Number.isSafeInteger(reply.nextOffset) || reply.nextOffset <= offset))
              )
                throw new Error(t('approval.ui.invalidSnapshot', 'Invalid approval snapshot.'));
              for (const card of reply.cards) {
                if (typeof card.sessionId !== 'string' || !card.sessionId)
                  throw new Error(t('approval.ui.invalidSnapshot', 'Invalid approval snapshot.'));
                const parsed = parseApprovalActivity({ approvals: [card] }, parsePoApprovalPrompt)?.approvals[0];
                if (parsed === undefined)
                  throw new Error(t('approval.ui.invalidSnapshot', 'Invalid approval snapshot.'));
                const sessionId = runtime.qualifySessionId?.(card.sessionId) ?? card.sessionId;
                const sessionCards = cards.get(sessionId) ?? [];
                sessionCards.push(hostLabel === undefined ? parsed : { ...parsed, hostLabel });
                cards.set(sessionId, sessionCards);
              }
              offset = reply.nextOffset;
            }
            if (stopped) return;
            // Include old sessions so decisions made on another client clear dormant cards too, but only
            // this computer's: another computer's snapshot owns its own cards.
            const known = Object.keys(approvalActivity.store.state).filter((sessionId) => owns(runtime, sessionId));
            let raced = false;
            for (const sessionId of new Set([...known, ...cards.keys()])) {
              // A channel frame or answer landed while this pass was in flight: its view is newer.
              if (
                epochMoved(epochs, sessionId, approvalActivity.select(approvalActivity.store.state, sessionId).epoch)
              ) {
                raced = true;
                continue;
              }
              const approvals = cards.get(sessionId) ?? [];
              approvalActivity.update(sessionId, (current) => ({
                ...current,
                approvals,
                answers: settleAnswers(approvals, current.answers),
                cardErrors: settleDecisionProblems(
                  current.approvals,
                  approvals,
                  current.cardErrors,
                  staleDecisionProblem(t),
                ),
                snapshotError: undefined,
              }));
            }
            if (raced && racedRetries < MAX_RACED_SNAPSHOT_RETRIES) {
              racedRetries += 1;
              requested = true;
            } else racedRetries = 0;
            approvalHosts.update((hosts) =>
              hosts.map((host) => (host.refresh === refresh ? { ...host, snapshotError: undefined } : host)),
            );
            approvalHostStatus.update(() => ({ connected: true, snapshotError: undefined }));
          } catch (error) {
            if (stopped || refreshing !== run) return;
            const message = error instanceof Error ? error.message : String(error);
            approvalHosts.update((hosts) =>
              hosts.map((host) => (host.refresh === refresh ? { ...host, snapshotError: message } : host)),
            );
            approvalHostStatus.update(() => ({
              connected: !isOfflineSnapshotError(message),
              snapshotError: message,
            }));
            // Keep the last known cards during disconnect; a reconnect retries immediately.
            for (const sessionId of Object.keys(approvalActivity.store.state).filter((id) => owns(runtime, id)))
              approvalActivity.update(sessionId, (current) => ({
                ...current,
                snapshotError: message,
              }));
          }
        }
      } finally {
        if (refreshing === run) refreshing = undefined;
      }
    })();
    return run;
  };
  const entry: ApprovalHost = { runtime, refresh, presentation };
  approvalHosts.update((current) => [...current, entry]);
  approvalHostStatus.update(() => ({ connected: true, snapshotError: undefined }));
  const disconnect = runtime.onHubConnected(() => {
    approvalHostStatus.update((current) => ({ ...current, connected: true }));
    // A lost connection may never settle its snapshot. Ignore late results from that run.
    refreshing = undefined;
    void refresh();
  });
  const timer = setInterval(() => void refresh(), SNAPSHOT_INTERVAL_MS);
  void refresh();
  return () => {
    stopped = true;
    stopPresentation();
    clearInterval(timer);
    disconnect();
    approvalHosts.update((current) => current.filter((item) => item.refresh !== refresh));
  };
}

/**
 * Sends one answer and shows it at once: the card leaves or reads as approved before the server
 * replies, and comes back if the server refuses. Undefined on success, otherwise the sentence the
 * card shows. Starts a background refresh of persisted state after both accepted and refused answers.
 */
export async function answerApproval(
  sessionId: string,
  id: string,
  method: 'decide' | 'dismiss',
  input: Record<string, unknown>,
  /** Calendar reviews pass false: the card stays as the server has it until the decision is acknowledged. */
  { optimistic = true }: { optimistic?: boolean } = {},
): Promise<string | undefined> {
  const staleProblem = staleDecisionProblem(t);
  if (
    method === 'decide' &&
    approvalActivity.select(approvalActivity.store.state, sessionId).cardErrors?.[id] === staleProblem
  )
    return staleProblem;
  const answer = method === 'dismiss' ? 'dismiss' : input.decision === 'approve' ? 'approve' : 'deny';
  approvalActivity.update(sessionId, (current) => {
    const nextErrors = current.cardErrors ? { ...current.cardErrors } : undefined;
    if (nextErrors) delete nextErrors[id];
    return {
      ...current,
      ...(optimistic ? { answers: { ...current.answers, [id]: answer } } : {}),
      error: undefined,
      cardErrors: nextErrors && Object.keys(nextErrors).length > 0 ? nextErrors : undefined,
      epoch: (current.epoch ?? 0) + 1,
    };
  });
  let reply: unknown;
  try {
    const hosts = approvalHosts.store.state;
    const runtime = hosts.find((item) => owns(item.runtime, sessionId))?.runtime;
    if (!runtime)
      throw new Error(
        hosts.length === 0
          ? t('approval.ui.notConnected', 'Approvals are not connected yet.')
          : t('approval.ui.hostDisconnected', 'The computer this request came from is not connected right now.'),
      );
    const localId = runtime.localSessionId?.(sessionId) ?? sessionId;
    const { approvals } = approvalActivity.select(approvalActivity.store.state, sessionId);
    if (needsDeviceCheck(approvals, id, method, input.decision)) {
      if (!runtime.requestWithStepUp)
        throw new Error(
          t(
            'approval.error.verifyDevice',
            'This approval needs a device check. Update this app, or approve it on the computer.',
          ),
        );
      reply = await approveVerified(runtime.requestWithStepUp, {
        sessionId: localId,
        id,
        revision: Number(input.revision),
      });
    } else
      reply = await runtime.invokeServerMethod({
        mount: { scope: 'host' },
        service: approvalMethodService,
        method,
        input: { ...input, sessionId: localId, id },
      });
  } catch (error) {
    reply = { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
  // A snapshot fetched while the answer was in flight predates it and must not apply.
  approvalActivity.update(sessionId, (current) => ({ ...current, epoch: (current.epoch ?? 0) + 1 }));
  const error = decisionFailure(reply, t);
  // Accepted answers stay until the server's own list reflects them; a refusal puts the card back and scopes the error to this card.
  if (error === undefined && !optimistic) {
    // Confirmed: settle the card now instead of waiting for the paginated snapshot.
    approvalActivity.update(sessionId, (current) => ({ ...current, answers: { ...current.answers, [id]: answer } }));
  }
  if (error !== undefined) {
    approvalActivity.update(sessionId, (current) => {
      const answers = optimistic
        ? Object.fromEntries(Object.entries(current.answers).filter(([key]) => key !== id))
        : current.answers;
      return {
        ...current,
        answers,
        cardErrors:
          error === staleProblem && current.approvals.find((card) => card.id === id)?.revision !== input.revision
            ? current.cardErrors
            : { ...current.cardErrors, [id]: error },
      };
    });
  }
  void approvalHosts.store.state.find((item) => owns(item.runtime, sessionId))?.refresh();
  return error;
}

/** Reads an immutable pinned evidence snapshot through the host-level global method (dormant-safe). */
export async function readApprovalEvidence(
  sessionId: string,
  approvalId: string,
  revision: number,
  pinIndex: number,
  /** Reads an HTML report whole (up to 2 MiB) instead of the bounded preview. */
  { full = false }: { readonly full?: boolean } = {},
): Promise<ApprovalEvidencePreview> {
  const hosts = approvalHosts.store.state;
  const runtime = hosts.find((item) => owns(item.runtime, sessionId))?.runtime;
  if (!runtime) {
    return {
      ok: false,
      message:
        hosts.length === 0
          ? t('approval.ui.notConnected', 'Approvals are not connected yet.')
          : t('approval.ui.hostDisconnected', 'The computer this request came from is not connected right now.'),
    };
  }
  try {
    const reply = await runtime.invokeServerMethod({
      mount: { scope: 'host' },
      service: approvalMethodService,
      method: 'evidence',
      input: {
        sessionId: runtime.localSessionId?.(sessionId) ?? sessionId,
        approvalId,
        revision,
        pinIndex,
        ...(full ? { full: true } : {}),
      },
    });
    return parseEvidencePreview(reply);
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}
