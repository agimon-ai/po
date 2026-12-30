import type { ChildConversationSpec, ChildGuidanceSendOutcome } from '@agimon-ai/po-core/native';

export type ChildSteer = NonNullable<ChildConversationSpec['steer']>;
export interface ChildDraftScope {
  authGeneration: string;
  ownerSessionId: string;
  contentSessionId?: string;
  sourceGeneration?: string;
  target: ChildSteer['draftTarget'];
}
export interface ChildDraft {
  readonly text: string;
  readonly pending?: boolean;
  readonly submitted?: string;
  readonly outcome?: ChildGuidanceSendOutcome;
}
const empty: ChildDraft = { text: '' };
const records = new Map<string, { scope: ChildDraftScope; draft: ChildDraft }>();
const listeners = new Set<() => void>();
export function childDraftKey({
  authGeneration,
  ownerSessionId,
  target,
  contentSessionId = ownerSessionId,
  sourceGeneration = authGeneration,
}: ChildDraftScope) {
  return JSON.stringify([
    authGeneration,
    target.hostId,
    ownerSessionId,
    target.kind,
    target.key,
    contentSessionId,
    sourceGeneration,
  ]);
}
function read(scope: ChildDraftScope) {
  return records.get(childDraftKey(scope))?.draft ?? empty;
}
function publish() {
  for (const listener of listeners) listener();
}
function write(scope: ChildDraftScope, draft: ChildDraft) {
  if (!draft.text && !draft.pending && !draft.outcome) records.delete(childDraftKey(scope));
  else records.set(childDraftKey(scope), { scope, draft });
  publish();
}
function purge(matches: (scope: ChildDraftScope) => boolean) {
  let changed = false;
  for (const [key, record] of records)
    if (matches(record.scope)) {
      records.delete(key);
      changed = true;
    }
  if (changed) publish();
}
/** Memory only. A purged in-flight request cannot recreate a draft on a late receipt. */
export const childDraftStore = {
  read,
  subscribe(this: void, listener: () => void) {
    listeners.add(listener);
    return () => {
      listeners.delete(listener);
    };
  },
  clear: () => purge(() => true),
  clearHost: (hostId: string) => purge((scope) => scope.target.hostId === hostId),
  clearSource: (id: string) => purge((scope) => (scope.contentSessionId ?? scope.ownerSessionId) === id),
  retainSourceGeneration: (id: string, generation: string) =>
    purge(
      (scope) =>
        (scope.contentSessionId ?? scope.ownerSessionId) === id &&
        (scope.sourceGeneration ?? scope.authGeneration) !== generation,
    ),
  clearOwner: (ownerSessionId: string) => purge((scope) => scope.ownerSessionId === ownerSessionId),
  retainGeneration: (hostId: string, generation: string) =>
    purge((scope) => scope.target.hostId === hostId && scope.authGeneration !== generation),
  edit(scope: ChildDraftScope, text: string) {
    const draft = read(scope);
    if (!draft.pending && !draft.submitted && draft.outcome?.status !== 'conflict') write(scope, { text });
  },
  dismiss(scope: ChildDraftScope, restore = false) {
    const draft = read(scope);
    if (!draft.pending) write(scope, { text: restore ? (draft.submitted ?? draft.text) : draft.text });
  },
  async send(scope: ChildDraftScope, send: ChildSteer['send'], uncertain: string) {
    const current = read(scope);
    if (current.pending || current.submitted || current.outcome?.status === 'conflict' || !current.text.trim()) return;
    const pending = { text: current.text, pending: true };
    write(scope, pending);
    let outcome: ChildGuidanceSendOutcome;
    try {
      outcome = await send(current.text.trim());
    } catch {
      outcome = { status: 'unconfirmed', notice: uncertain };
    }
    if (read(scope) !== pending) return;
    switch (outcome.status) {
      case 'delivered':
        write(scope, outcome.notice ? { text: '', outcome } : empty);
        break;
      case 'resumed-on-legacy-server':
        write(scope, { text: '', outcome });
        break;
      case 'unconfirmed':
        write(scope, { text: '', submitted: current.text, outcome });
        break;
      default:
        write(scope, { text: current.text, outcome });
    }
  },
};
