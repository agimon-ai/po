import type { ApprovalCardWire } from '../../../../../types/approvalActivity';
import { applyAnswers, isOfflineSnapshotError, type ApprovalAnswers } from './approvalActivityModel';

export function isComputerConsent(card: ApprovalCardWire) {
  const { kind, name } = card.operation;
  return kind === 'tool' && (name === 'computer_fast_request' || name === 'computer_live_request');
}

type Pause =
  | 'hover'
  | 'focus'
  | 'accessibility'
  | 'touch'
  | 'pointer'
  | 'scroll'
  | 'preview'
  | 'evidence'
  | 'editing'
  | 'hidden'
  | 'background'
  | 'unfocused'
  | 'offline'
  | 'blocking'
  | 'locked';

interface Activity {
  approvals: readonly ApprovalCardWire[];
  answers: ApprovalAnswers;
  snapshotError?: string;
  cardErrors?: Readonly<Record<string, string>>;
}

type Answer = (
  sessionId: string,
  id: string,
  method: 'decide',
  input: Record<string, unknown>,
  options: { optimistic: false },
) => Promise<string | undefined>;

// Ignore changing session metadata and permissions. Changed evidence requires a fresh review even on the same revision.
export function approvalIdentity(card: ApprovalCardWire) {
  return JSON.stringify([
    card.id,
    card.revision,
    card.content,
    card.details,
    card.artifacts,
    card.report,
    card.pinnedArtifacts,
    card.pinnedEvidenceCount,
    card.evidenceRequired,
  ]);
}

interface Entry {
  card: ApprovalCardWire;
  key: string;
  deferred: boolean;
  reviewing?: boolean;
  feedback: string;
  sending: boolean;
  accepted: boolean;
  error?: string;
}

/** Owned by one runtime, never serialized. Only an explicitly mounted prompt can start a clock. */
export function createApprovalPresentation(read: (sessionId: string) => Activity, answer: Answer) {
  const sessions = new Map<string, { activity: Activity; entries: Entry[] }>();
  const listeners = new Set<() => void>();
  let stopped = false;
  let version = 0;
  let mounted: { sessionId: string; pauses: Set<Pause> } | undefined;
  let timed: Entry | undefined;
  let timer: ReturnType<typeof setTimeout> | undefined;

  function reconcile(sessionId: string) {
    const activity = read(sessionId);
    const prior = sessions.get(sessionId);
    if (prior?.activity === activity) return false;
    const previous = new Map(prior?.entries.map((entry) => [entry.key, entry]));
    const entries = applyAnswers(activity.approvals, activity.answers)
      .filter((card) => card.state === 'pending' && !card.sessionGone)
      .map((card) => {
        const key = approvalIdentity(card);
        const entry: Entry = previous.get(key) ?? {
          card,
          key,
          deferred: false,
          feedback: '',
          sending: false,
          accepted: false,
        };
        entry.card = card;
        entry.error = activity.cardErrors?.[card.id];
        return entry;
      });
    sessions.set(sessionId, { entries, activity });
    return true;
  }
  function queue(sessionId: string) {
    if (!stopped && !sessions.has(sessionId)) reconcile(sessionId);
    return sessions.get(sessionId)?.entries ?? [];
  }
  function find(sessionId: string, card: ApprovalCardWire) {
    const key = approvalIdentity(card);
    return queue(sessionId).find((entry) => entry.key === key && entry.card.canDecide !== false && !entry.accepted);
  }
  function prompt(sessionId: string) {
    const entries = queue(sessionId).filter(
      (entry) => !entry.deferred && !entry.accepted && entry.card.canDecide !== false,
    );
    return (
      entries.find((entry) => entry.reviewing) ?? entries.find((entry) => isComputerConsent(entry.card)) ?? entries[0]
    );
  }

  function changed() {
    const current = mounted && prompt(mounted.sessionId);
    const next =
      current &&
      !isComputerConsent(current.card) &&
      mounted &&
      !isOfflineSnapshotError(read(mounted.sessionId).snapshotError) &&
      !mounted.pauses.size &&
      !current.feedback &&
      !current.error &&
      !current.sending
        ? current
        : undefined;
    // The five-second snapshot poll must not renew an uninterrupted idle interval.
    if (next !== timed) {
      clearTimeout(timer);
      timed = next;
      if (next)
        timer = setTimeout(() => {
          if (timed !== next) return;
          next.deferred = true;
          changed();
        }, 15000);
    }
    version++;
    for (const listener of listeners) listener();
  }
  return {
    subscribe(this: void, listener: () => void) {
      listeners.add(listener);
      return () => {
        listeners.delete(listener);
      };
    },
    getSnapshot: () => version,
    sync(this: void) {
      let dirty = false;
      for (const sessionId of sessions.keys()) if (reconcile(sessionId)) dirty = true;
      if (dirty) changed();
    },
    dispose() {
      stopped = true;
      mounted = undefined;
      sessions.clear();
      changed();
      listeners.clear();
    },
    prompt: (sessionId: string) => prompt(sessionId)?.card,
    /** True while the mounted prompt for this session holds its idle clock, for a "Paused while you read" cue. */
    isPaused(this: void, sessionId: string) {
      return mounted?.sessionId === sessionId && mounted.pauses.size > 0;
    },
    railCards(sessionId: string | null, cards: readonly ApprovalCardWire[]) {
      // A queued prompt is not necessarily on screen (for example outside Conversation).
      const visible = sessionId && mounted?.sessionId === sessionId ? prompt(sessionId)?.card : undefined;
      if (!visible) return cards;
      return cards.filter(
        (card) => card.state !== 'pending' || card.id !== visible.id || card.revision !== visible.revision,
      );
    },
    mount(sessionId: string, initial: readonly Pause[] = []) {
      const owner = { sessionId, pauses: new Set(initial) };
      clearTimeout(timer);
      timed = undefined;
      mounted = owner;
      changed();
      return {
        pause(reason: Pause, active: boolean) {
          if (mounted !== owner || owner.pauses.has(reason) === active) return;
          if (active) owner.pauses.add(reason);
          else owner.pauses.delete(reason);
          changed();
        },
        unmount() {
          if (mounted === owner) {
            mounted = undefined;
            changed();
          }
        },
      };
    },
    later(sessionId: string, card: ApprovalCardWire) {
      const entry = find(sessionId, card);
      if (entry) {
        entry.deferred = true;
        changed();
      }
    },
    review(sessionId: string, card: ApprovalCardWire) {
      const entry = find(sessionId, card);
      if (entry) {
        entry.deferred = false;
        for (const item of queue(sessionId)) item.reviewing = item === entry;
        changed();
      }
    },
    busy: (sessionId: string, card: ApprovalCardWire) => {
      const entry = find(sessionId, card);
      return !entry || entry.sending;
    },
    feedback: (sessionId: string, card: ApprovalCardWire) => find(sessionId, card)?.feedback ?? '',
    setFeedback(sessionId: string, card: ApprovalCardWire, text: string) {
      const entry = find(sessionId, card);
      if (entry) {
        entry.feedback = text;
        changed();
      }
    },
    async decide(
      sessionId: string,
      card: ApprovalCardWire,
      decision: 'approve' | 'deny',
      offline: boolean,
      submittedFeedback?: string,
      liveReviewId?: string,
    ) {
      const entry = find(sessionId, card);
      if (
        !entry ||
        entry.sending ||
        offline ||
        isOfflineSnapshotError(read(sessionId).snapshotError) ||
        (mounted?.sessionId === sessionId && mounted.pauses.has('offline'))
      )
        return;
      entry.sending = true;
      changed();
      const feedback = (submittedFeedback ?? entry.feedback).trim();
      try {
        const error = await answer(
          sessionId,
          card.id,
          'decide',
          {
            id: card.id,
            revision: card.revision,
            decision,
            ...(decision === 'approve' && liveReviewId ? { liveReviewId } : {}),
            ...(feedback ? { feedback } : {}),
          },
          { optimistic: false },
        );
        entry.accepted = error === undefined;
        entry.error = error;
        return error;
      } finally {
        entry.sending = false;
        changed();
      }
    },
  };
}
