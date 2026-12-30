import { t } from '@agimon-ai/po-core/web';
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
} from '@agimon-ai/po-core/web';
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
  /** Answers sent from this page that the server has not reflected yet, shown at once. */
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
  const read = () => approvalActivity.select(approvalActivity.store.state, sessionId);
  return useSyncExternalStore(subscribe, read, read);
}

/** The group shows only while this session itself waits; gone sessions are answered from Home. */
export const approvalActivitySource = {
  subscribe(this: void, listener: () => void) {
    const subscription = approvalActivity.store.subscribe(listener);
    const stopHost = subscribeHostStatus(listener);
    const stopPresentation = approvalPresentation.store.state?.subscribe(listener);
    return () => {
      subscription.unsubscribe();
      stopHost();
      stopPresentation?.();
    };
  },
  isActive(sessionId: string | null) {
    const activity = approvalActivity.select(approvalActivity.store.state, sessionId);
    const cards = applyAnswers(activity.approvals, activity.answers);
    return (approvalPresentation.store.state?.railCards(sessionId, cards) ?? cards).length > 0;
  },
};

/** Every session's open cards, for Home. */
export function useHomeApprovals(): HomeApproval[] {
  const read = () => approvalActivity.store.state;
  const state = useSyncExternalStore(approvalActivitySource.subscribe, read, read);
  return useMemo(() => homeApprovals(state), [state]);
}

const approvalHostStatus = defineHostStore<{ connected: boolean; snapshotError?: string }>({ connected: true });

function subscribeHostStatus(listener: () => void) {
  const subscription = approvalHostStatus.store.subscribe(listener);
  return () => subscription.unsubscribe();
}

/** Connection and snapshot refresh status for Home and Activity, even when 0 cards are loaded. */
export function useHomeApprovalStatus(): HomeApprovalStatus {
  const readState = () => approvalActivity.store.state;
  const state = useSyncExternalStore(approvalActivitySource.subscribe, readState, readState);
  const readHost = () => approvalHostStatus.store.state;
  const host = useSyncExternalStore(subscribeHostStatus, readHost, readHost);
  return useMemo(
    () => homeApprovalStatus(state, { connected: host.connected, hostSnapshotError: host.snapshotError }),
    [state, host],
  );
}

function sessionSnapshotError(sessionId: string | null): string | undefined {
  if (sessionId === null) return undefined;
  return REMOTE_SESSION.test(sessionId) ? undefined : approvalHostStatus.store.state.snapshotError;
}

export function useApprovalSnapshotError(sessionId: string | null): string | undefined {
  const read = () => sessionSnapshotError(sessionId);
  return useSyncExternalStore(subscribeHostStatus, read, read);
}

/** Triggers a manual approval snapshot refresh (e.g. from an inline Retry button). */
export function refreshApprovals(): Promise<void> {
  return approvalRefresh.store.state?.() ?? Promise.resolve();
}

/** A missing or replaced runtime cannot confirm that a request has gone away. */
export async function refreshHomeRequest(sessionId: string): Promise<boolean> {
  const refresh = approvalRefresh.store.state;
  if (!refresh || REMOTE_SESSION.test(sessionId)) return false;
  await refresh();
  return approvalRefresh.store.state === refresh && approvalHostStatus.store.state.snapshotError === undefined;
}

export const approvalActivityChannel = approvalActivity.channel<ApprovalActivityPayload>({
  channel: approvalActivityChannelType,
  parse: (input) => parseApprovalActivity(input, parsePoApprovalPrompt),
  reduce: (current, { approvals: incoming, voiceCard }, sessionId) => {
    // The host snapshot owns removals for this page's own sessions: a shrinking frame (an unbound or
    // rebinding session) keeps the cards it left out until the next snapshot pass confirms they are gone.
    // Session-scoped pages and other hosts' sessions have no snapshot, so their channel stays authoritative.
    const refresh = snapshotRefreshFor(sessionId);
    const { approvals, shrank } =
      refresh === undefined
        ? { approvals: incoming, shrank: false }
        : reconcileChannelCards(current.approvals, incoming);
    if (shrank && refresh !== undefined) queueMicrotask(() => void refresh());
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

/** The host snapshot refresh that owns this session's removals, when one exists. */
function snapshotRefreshFor(sessionId: string): (() => Promise<void>) | undefined {
  if (approvalSessionScoped.store.state || REMOTE_SESSION.test(sessionId)) return undefined;
  return approvalRefresh.store.state;
}

const approvalInvoker = defineHostStore<WebPluginRuntime['invokeServerMethod'] | undefined>(undefined);
const approvalRequest = defineHostStore<WebPluginRuntime['requestWithStepUp']>(undefined);
const approvalRefresh = defineHostStore<(() => Promise<void>) | undefined>(undefined);
/** True on a page with no host-scoped connection: answers go to the asking session, cards come from its channel. */
const approvalSessionScoped = defineHostStore(false);
const SNAPSHOT_INTERVAL_MS = 5_000;
/**
 * Another host's session, `<host UUID>/<id>`. The page's own hub lists only plain ids and cannot answer for it, so
 * its cards come from its channel and its answers go to the session itself.
 */
const REMOTE_SESSION = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\//iu;

const approvalPresentation = defineHostStore<ReturnType<typeof createApprovalPresentation> | undefined>(undefined);
export function approvalPresentationFor(_sessionId: string) {
  return approvalPresentation.store.state;
}

/** Hydrates persisted cards even when their session plugin is not mounted. Never wakes a session. */
export function startApprovalRuntime(runtime: WebPluginRuntime): () => void {
  const presentation = createApprovalPresentation(
    (sessionId) => approvalActivity.select(approvalActivity.store.state, sessionId),
    answerApproval,
  );
  const subscription = approvalActivity.store.subscribe(presentation.sync);
  approvalPresentation.update(() => presentation);
  const stopPresentation = () => {
    subscription.unsubscribe();
    presentation.dispose();
    approvalPresentation.update((current) => (current === presentation ? undefined : current));
  };
  const invoke: WebPluginRuntime['invokeServerMethod'] = (call) => runtime.invokeServerMethod(call);
  if (runtime.hostMethods === false) {
    approvalInvoker.update(() => invoke);
    approvalSessionScoped.update(() => true);
    return () => {
      stopPresentation();
      approvalInvoker.update((current) => (current === invoke ? undefined : current));
      approvalSessionScoped.update(() => false);
    };
  }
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
                const sessionCards = cards.get(card.sessionId) ?? [];
                sessionCards.push(parsed);
                cards.set(card.sessionId, sessionCards);
              }
              offset = reply.nextOffset;
            }
            if (stopped) return;
            // Include old sessions so decisions made on another client clear dormant cards too.
            let raced = false;
            for (const sessionId of new Set([...Object.keys(approvalActivity.store.state), ...cards.keys()])) {
              if (REMOTE_SESSION.test(sessionId)) continue;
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
            approvalHostStatus.update(() => ({ connected: true, snapshotError: undefined }));
          } catch (error) {
            if (stopped) return;
            const message = error instanceof Error ? error.message : String(error);
            approvalHostStatus.update(() => ({
              connected: !isOfflineSnapshotError(message),
              snapshotError: message,
            }));
            // Keep the last known cards during disconnect; a reconnect retries immediately.
            for (const sessionId of Object.keys(approvalActivity.store.state)) {
              if (REMOTE_SESSION.test(sessionId)) continue;
              approvalActivity.update(sessionId, (current) => ({
                ...current,
                snapshotError: message,
              }));
            }
          }
        }
      } finally {
        if (refreshing === run) refreshing = undefined;
      }
    })();
    return run;
  };
  approvalInvoker.update(() => invoke);
  const request = runtime.requestWithStepUp?.bind(runtime);
  approvalRequest.update(() => request);
  approvalRefresh.update(() => refresh);
  approvalHostStatus.update(() => ({ connected: true, snapshotError: undefined }));
  const disconnect = runtime.onHubConnected(() => {
    approvalHostStatus.update((current) => ({ ...current, connected: true }));
    void refresh();
  });
  const timer = setInterval(() => void refresh(), SNAPSHOT_INTERVAL_MS);
  void refresh();
  return () => {
    stopped = true;
    stopPresentation();
    clearInterval(timer);
    disconnect();
    approvalInvoker.update((current) => (current === invoke ? undefined : current));
    approvalRequest.update((current) => (current === request ? undefined : current));
    approvalRefresh.update((current) => (current === refresh ? undefined : current));
    approvalHostStatus.update(() => ({ connected: false, snapshotError: undefined }));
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
    const invoke = approvalInvoker.store.state;
    if (!invoke) throw new Error(t('approval.ui.notConnected', 'Approvals are not connected yet.'));
    const { approvals } = approvalActivity.select(approvalActivity.store.state, sessionId);
    const request = approvalRequest.store.state;
    const verify = needsDeviceCheck(approvals, id, method, input.decision);
    // Another computer checks its own devices, so its card is approved there.
    if (verify && (!request || REMOTE_SESSION.test(sessionId)))
      throw new Error(
        t(
          'approval.error.verifyDevice',
          'This approval needs a device check. Update this app, or approve it on the computer.',
        ),
      );
    reply = verify
      ? await approveVerified(request!, { sessionId, id, revision: Number(input.revision) })
      : await invoke(
          approvalSessionScoped.store.state || REMOTE_SESSION.test(sessionId)
            ? {
                mount: { scope: 'session', sessionId },
                service: approvalMethodService,
                method,
                input:
                  method === 'decide'
                    ? {
                        id,
                        revision: input.revision,
                        decision: input.decision,
                        ...(input.decision === 'approve' && input.liveReviewId
                          ? { liveReviewId: input.liveReviewId }
                          : {}),
                        ...(input.feedback === undefined ? {} : { feedback: input.feedback }),
                      }
                    : { id },
              }
            : {
                mount: { scope: 'host' },
                service: approvalMethodService,
                method,
                input: { ...input, sessionId, id },
              },
        );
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
  void approvalRefresh.store.state?.();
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
  const invoke = approvalInvoker.store.state;
  if (!invoke) return { ok: false, message: t('approval.ui.notConnected', 'Approvals are not connected yet.') };
  try {
    const reply = await invoke({
      mount: { scope: 'host' },
      service: approvalMethodService,
      method: 'evidence',
      input: { sessionId, approvalId, revision, pinIndex, ...(full ? { full: true } : {}) },
    });
    return parseEvidencePreview(reply);
  } catch (error) {
    return { ok: false, message: error instanceof Error ? error.message : String(error) };
  }
}
