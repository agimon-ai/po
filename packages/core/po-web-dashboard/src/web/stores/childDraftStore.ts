import type { ChildConversationSpec, ChildGuidanceSendOutcome } from '@agimon-ai/po-core/web';
import { Store } from '@tanstack/store';

import { accountStore } from './accountStore';
import { resolveSessionLiveStatus } from './sessionLiveStatusStore';
import { sessionsStore } from './sessionsStore';

export type ChildSteer = NonNullable<ChildConversationSpec['steer']>;
export interface DraftScope {
  ownerSessionId: string;
  contentSessionId: string;
  generation: string;
  sourceGeneration: string;
  target: ChildSteer['draftTarget'];
}
export function childDraftKey(scope: DraftScope) {
  const { generation, sourceGeneration, ownerSessionId, contentSessionId, target } = scope;
  return JSON.stringify([
    generation,
    sourceGeneration,
    target.hostId,
    ownerSessionId,
    contentSessionId,
    target.kind,
    target.key,
  ]);
}
export interface ChildDraft {
  text: string;
  pending?: boolean;
  held?: string;
  notice?: string;
  conflict?: boolean;
}
export const emptyChildDraft: ChildDraft = { text: '' };
export const childDraftStore = new Store(new Map<string, { scope: DraftScope; draft: ChildDraft }>());
export function currentScope(scope: DraftScope) {
  const owner = resolveSessionLiveStatus(scope.ownerSessionId);
  const source = resolveSessionLiveStatus(scope.contentSessionId);
  return (
    owner.authGeneration === scope.generation &&
    source.authGeneration === scope.sourceGeneration &&
    owner.authorization !== 'denied' &&
    source.authorization !== 'denied'
  );
}
function purge() {
  const current = childDraftStore.state;
  if (!current.size) return;
  const next = new Map([...current].filter(([, entry]) => currentScope(entry.scope)));
  if (next.size !== current.size) childDraftStore.setState(() => next);
}
accountStore.subscribe(purge);
sessionsStore.subscribe(purge);
export function updateChildDraft(scope: DraftScope, patch: Partial<ChildDraft>) {
  if (!currentScope(scope)) return;
  const key = childDraftKey(scope);
  childDraftStore.setState((state) =>
    new Map(state).set(key, { scope, draft: { ...(state.get(key)?.draft ?? emptyChildDraft), ...patch } }),
  );
}
export async function sendChildGuidance(scope: DraftScope, steer: ChildSteer, uncertain: string) {
  const key = childDraftKey(scope);
  const draft = childDraftStore.state.get(key)?.draft;
  if (
    steer.draftTarget.hostId !== scope.target.hostId ||
    steer.draftTarget.kind !== scope.target.kind ||
    steer.draftTarget.key !== scope.target.key ||
    !draft?.text.trim() ||
    draft.pending ||
    draft.held ||
    draft.conflict ||
    steer.disabledReason ||
    !currentScope(scope)
  )
    return;
  if (resolveSessionLiveStatus(scope.ownerSessionId).authorization !== 'interactive') return;
  const source = resolveSessionLiveStatus(scope.contentSessionId);
  if (
    source.authorization !== 'interactive' &&
    !(scope.target.kind === 'yaml-step' && source.authorization === 'read-only')
  )
    return;
  updateChildDraft(scope, { pending: true, notice: undefined });
  const submitted = childDraftStore.state.get(key);
  let result: ChildGuidanceSendOutcome;
  try {
    result = await steer.send(draft.text);
  } catch {
    result = { status: 'unconfirmed', notice: uncertain };
  }
  // Do not recreate a revoked draft, even after a rapid re-admission.
  if (childDraftStore.state.get(key) !== submitted) return;
  switch (result.status) {
    case 'delivered':
    case 'resumed-on-legacy-server':
      updateChildDraft(scope, { text: '', pending: false, notice: result.notice });
      break;
    case 'unconfirmed':
      updateChildDraft(scope, { text: '', pending: false, held: draft.text, notice: result.notice });
      break;
    case 'unavailable':
      updateChildDraft(scope, { pending: false, notice: result.reason });
      break;
    case 'conflict':
    case 'rejected':
      updateChildDraft(scope, { pending: false, notice: result.error, conflict: result.status === 'conflict' });
      break;
  }
}
