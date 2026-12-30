import { WORKFLOW_STEP_SESSION_PROVENANCE } from '@agimon-ai/po-core/hubChannel';
import { t, type TransientTab, type WebPluginContextItem } from '@agimon-ai/po-core/web';
import { Store } from '@tanstack/store';

import { toolPathHint } from '../lib/attachmentNotes';
import { builtinCommandFrame, newClientRequestId } from '../lib/commands';
import { captureComposerSubmit, composerSubmitBinding, publishComposerSubmission } from '../lib/composerSubmissions';
import { splitHostId } from '../lib/hostIdentity';
import { lookupSavedPrompt, UncertainPrompt, reviveSession, submitSavedPrompt } from '../lib/hubApi';
import { hasSessionProtocol, steerEndedMessage } from '../lib/sessionProtocolCommands';
import { traceStore } from '../lib/uiTrace';
import { accountStore } from './accountStore';
import { type Collaboration, currentRoom, deliverRoom, isTeamSession } from './collaborationStore';
import { createComposerRequestId, recipientIds } from './composerPersistence';
import {
  acknowledgeRestoredDraft,
  promptStorageKey,
  submittedDraftIds,
  saveComposerDrafts,
  clearComposerState,
  composerAccess,
  isProtectedComposerDraft,
  composerStore,
  type ComposerAttachment,
  type ComposerImageAttachment,
  tabComposerContext,
} from './composerStore';
import { sessionsStore, whenSessionReady } from './sessionsStore';
import { applySessionFrame, queueFollowUpWithAck, submitMessageWithAck } from './sessionStore';

/** Admission belongs to the session, not to whichever template currently shows its composer. */
export const composerSubmissionStore = traceStore(
  'composerSubmissions',
  new Store<ReadonlySet<string>>(new Set<string>()),
);

// A revoked draft releases admission immediately. Its late callbacks cannot release a newer send.
const claims = new Map<string, symbol>();
function release(id: string, claim: symbol) {
  if (claims.get(id) !== claim) return;
  claims.delete(id);
  composerSubmissionStore.setState(() => new Set(claims.keys()));
}
composerStore.subscribe(() => {
  for (const [id, claim] of claims) if (!composerStore.state[id]) release(id, claim);
});

// Tab-local only. Never persist prompt text or images in the receipt marker.
const outstanding = new Map<string, string>();
function marker(key: string) {
  try {
    return outstanding.get(key) ?? window.sessionStorage.getItem(key);
  } catch {
    return outstanding.get(key);
  }
}
function remember(key: string, request?: string) {
  if (request) outstanding.set(key, request);
  else outstanding.delete(key);
  try {
    if (request) window.sessionStorage.setItem(key, request);
    else window.sessionStorage.removeItem(key);
  } catch {
    /* Private browsing may only support in-memory reconciliation. */
  }
}

// The receipt has no attempt id. Follow the first observed startup from dispatch,
// never a pre-existing failure, a stop failure or a later attempt.
export const promptWakeStore = traceStore('promptWake', new Store<ReadonlyMap<string, 'saved' | 'failed'>>(new Map()));
const wakes = new Map<string, { key: string; attemptId?: number; admitted: boolean }>();
function refreshWakes() {
  for (const [id, wake] of wakes) {
    const meta = sessionsStore.state.byId[id];
    const row = sessionsStore.state.lifecycle?.[id];
    const starting = row && (row.state === 'opening' || row.state.startsWith('waiting_'));
    if (starting) wake.attemptId ??= row.attemptId;
    const access = composerAccess(id);
    const failed =
      wake.admitted && row?.state === 'failed' && row.reason !== 'stop_failed' && wake.attemptId === row.attemptId;
    const pending =
      wake.attemptId === undefined ? !row || row.state === 'dormant' : starting && wake.attemptId === row.attemptId;
    if (
      !meta?.canInteract ||
      !meta.summary.dormant ||
      wake.key !== promptStorageKey(id) ||
      access.readAccess !== 'readable' ||
      access.writeAuthority === 'auth_denied' ||
      (!pending && !failed)
    )
      wakes.delete(id);
    const status = wakes.has(id) && wake.admitted ? (failed ? 'failed' : 'saved') : undefined;
    if (promptWakeStore.state.get(id) === status) continue;
    const next = new Map(promptWakeStore.state);
    if (status) next.set(id, status);
    else next.delete(id);
    promptWakeStore.setState(() => next);
  }
}
sessionsStore.subscribe(refreshWakes);
composerStore.subscribe(refreshWakes);
accountStore.subscribe(refreshWakes);

function observeWake(id: string, key: string) {
  const wake = { key, admitted: false };
  wakes.set(id, wake);
  refreshWakes();
  return (receiptId?: string) => {
    if (wakes.get(id) !== wake) return;
    if (!receiptId) wakes.delete(id);
    else {
      wake.admitted = true;
      refreshWakes();
    }
  };
}

async function reconcile(id: string, key: string, request: string) {
  const claim = Symbol();
  claims.set(id, claim);
  composerSubmissionStore.setState(() => new Set(claims.keys()));
  const finishWake = observeWake(id, key);
  let receiptId: string | undefined;
  try {
    const result = await lookupSavedPrompt(id, request).catch(() => undefined);
    if (claims.get(id) !== claim || promptStorageKey(id) !== key || !sessionsStore.state.byId[id]?.canInteract)
      return false;
    if (result !== undefined) remember(key);
    if (!result) {
      applySessionFrame(id, { type: 'error', message: new UncertainPrompt().message });
      return false;
    }
    receiptId = result.receiptId;
    acknowledgeRestoredDraft(id, request);
    saveComposerDrafts();
    return true;
  } finally {
    finishWake(receiptId);
    release(id, claim);
  }
}

// Wait for authorized metadata, not a live protocol or wake, after reload.
let lastKey: string | undefined;
sessionsStore.subscribe(() => {
  const id = sessionsStore.state.activeId;
  if (!id || !sessionsStore.state.byId[id]?.canInteract) {
    lastKey = undefined;
    return;
  }
  const key = promptStorageKey(id);
  if (lastKey === key) return;
  lastKey = key;
  const request = marker(key);
  if (request && !claims.has(id)) void reconcile(id, key, request);
});

export function attachmentPrompt(
  draft: string,
  attachments: ComposerAttachment[],
  tabContext?: WebPluginContextItem,
): string {
  const parts: string[] = [];
  const trimmed = draft.trim();
  if (trimmed) parts.push(trimmed);
  for (const attachment of attachments) {
    if (attachment.kind === 'image') continue;
    const safeName = attachment.name.replace(/[\r\n]/g, ' ').slice(0, 200);
    if (attachment.kind === 'file') {
      parts.push(
        `Attached file "${safeName}" (${attachment.mimeType}, ${String(attachment.size)} bytes) saved at ${attachment.path}. ${toolPathHint(attachment.path)}`,
      );
      continue;
    }
    parts.push(
      attachment.kind === 'context'
        ? `Referenced context "${safeName}":\n\n${attachment.content}`
        : `Attached file "${safeName}":\n\n${attachment.content}`,
    );
    if (attachment.kind === 'text' && attachment.path !== undefined) {
      parts.push(`"${safeName}" is also saved at ${attachment.path}. ${toolPathHint(attachment.path)}`);
    }
  }
  if (parts.length === 0 && attachments.some((attachment) => attachment.kind === 'image')) {
    parts.push('Please review the attached image.');
  }
  for (const attachment of attachments) {
    if (attachment.kind !== 'image' || attachment.path === undefined) continue;
    const safeName = attachment.name.replace(/[\r\n]/g, ' ').slice(0, 200);
    parts.push(`Attached image "${safeName}" is also saved at ${attachment.path}. ${toolPathHint(attachment.path)}`);
  }
  if (tabContext !== undefined) parts.push(`Referenced context "${tabContext.label}":\n\n${tabContext.content}`);
  return parts.join('\n\n');
}

/** Reads the latest draft and claims admission synchronously, including across a dashboard remount. */
export async function submitComposerDraft(
  sessionId: string | null,
  delivery: 'submit' | 'queue',
  composerContext?: TransientTab['composerContext'],
  route?: { room?: Collaboration; targetOperationId?: string | null },
): Promise<boolean> {
  if (sessionId === null || composerSubmissionStore.state.has(sessionId)) return false;
  const targetOperationId = route?.targetOperationId;
  const meta = sessionsStore.state.byId[sessionId];
  const draft = composerStore.state[sessionId];
  const dormant = meta?.summary.dormant === true;
  const connecting = meta?.attach === 'connecting' || meta?.attach === 'detached';
  const ordinary = !route?.room && !draft?.mentions?.length && !draft?.draft.trimStart().startsWith('/');
  // An attached upsert can arrive before the browser has bound the live sender.
  const direct =
    ordinary &&
    delivery === 'submit' &&
    targetOperationId === undefined &&
    (dormant || connecting || !hasSessionProtocol(sessionId));
  const activating = dormant || connecting || direct;
  const authority = composerAccess(sessionId).writeAuthority;
  const roomAtSend = currentRoom(sessionId);
  const owner = composerSubmitBinding(sessionId);
  const account = accountStore.state.draftOwnerKey;
  let deliveryRoom = route?.room;
  if (
    !draft ||
    isProtectedComposerDraft(draft) ||
    draft.pendingAttachments > 0 ||
    (!draft.draft.trim() && draft.attachments.length === 0) ||
    !meta ||
    (meta.attach !== 'attached' && !connecting) ||
    (activating
      ? delivery !== 'submit' ||
        targetOperationId !== undefined ||
        !meta.canInteract ||
        meta.summary.sessionProvenance === WORKFLOW_STEP_SESSION_PROVENANCE ||
        (authority !== 'read_only' && authority !== 'interactive' && authority !== 'cached_authorized') ||
        sessionsStore.state.activeId !== sessionId ||
        roomAtSend?.canInteract === false ||
        (route?.room && roomAtSend !== route.room)
      : authority !== 'interactive')
  )
    return false;

  if (delivery === 'queue' && builtinCommandFrame(draft.draft) !== undefined) {
    applySessionFrame(sessionId, {
      type: 'error',
      message: t(
        'webDashboard.composer.builtinCannotQueue',
        'Built-in commands like /compact and /clear cannot be queued. Use Send instead.',
      ),
    });
    return false;
  }

  const key = promptStorageKey(sessionId);
  const pending = marker(key);
  if (pending) return reconcile(sessionId, key, pending);
  const claim = Symbol();
  claims.set(sessionId, claim);
  let trackedRequest: string | undefined;
  let finishWake: ReturnType<typeof observeWake> | undefined;
  const currentClaim = () => claims.get(sessionId) === claim && accountStore.state.draftOwnerKey === account;
  composerSubmissionStore.setState(() => new Set(claims.keys()));
  try {
    // Once dispatched, a hub prompt belongs to the session even if focus moves.
    // Protocol-only actions still require focus when their wait finishes.
    const isCurrent = () => {
      const latest = sessionsStore.state.byId[sessionId];
      // Saved history has no protocol actor. Its first live room may bind during activation.
      const liveRoom = currentRoom(sessionId);
      const actor = composerSubmitBinding(sessionId);
      return (
        (direct || sessionsStore.state.activeId === sessionId) &&
        latest?.canInteract &&
        currentClaim() &&
        latest.summary.workspaceId === meta.summary.workspaceId &&
        latest.summary.sessionProvenance !== WORKFLOW_STEP_SESSION_PROVENANCE &&
        composerStore.state[sessionId] === draft &&
        (actor === owner || (!owner && actor && actor.actorId === liveRoom?.actorId)) &&
        (!roomAtSend || liveRoom === roomAtSend) &&
        (!liveRoom || (liveRoom.canInteract && liveRoom.state === 'on'))
      );
    };
    const canSubmit = (): boolean => {
      if (!currentClaim()) return false;
      const access = composerAccess(sessionId);
      return direct
        ? !!isCurrent() &&
            access.readAccess === 'readable' &&
            access.writeAuthority !== 'auth_denied' &&
            access.writeAuthority !== 'revoked' &&
            (access.writeAuthority !== 'unverified_offline' || access.transportFreshness === 'offline')
        : access.writeAuthority === 'interactive';
    };
    if (
      !direct &&
      (activating ||
        (!hasSessionProtocol(sessionId) &&
          (targetOperationId !== undefined || draft.draft.trimStart().startsWith('/'))))
    ) {
      // Commands and addressed delivery still need a live protocol.
      if (!isCurrent()) return false;
      const host = splitHostId(sessionId)?.hostId ?? 'default';
      const epoch = sessionsStore.state.hostAuthOwnerEpochs?.[host];
      let missing: string | undefined;
      const stillCurrent = () => {
        const latest = sessionsStore.state.byId[sessionId];
        if (sessionsStore.state.hostAuthOwnerEpochs?.[host] !== epoch) return false;
        if (
          missing !== undefined &&
          currentClaim() &&
          sessionsStore.state.activeId === sessionId &&
          (!latest || (latest.summary.workspaceId === meta.summary.workspaceId && !latest.canInteract))
        )
          throw new Error(missing);
        return isCurrent();
      };
      if (dormant) {
        const result = await reviveSession(sessionId);
        // Another wake may have published the session before our summary arrived.
        if ('error' in result && result.status === 404) missing = result.error;
        if (!stillCurrent()) return false;
        if ('error' in result && result.status !== 404) throw new Error(result.error);
        if ('deferred' in result) return false;
      }
      let ready = false;
      await whenSessionReady(sessionId, () => {
        ready = true;
      });
      if (!stillCurrent()) return false;
      if (missing !== undefined && (!ready || sessionsStore.state.byId[sessionId]?.summary.dormant || !canSubmit()))
        throw new Error(missing);
      if (!ready)
        throw new Error(
          t('webDashboard.composer.activationTimeout', 'The session did not connect. Try sending again.'),
        );
      if (!canSubmit()) return false;
      const liveRoom = currentRoom(sessionId);
      if (isTeamSession(sessionId, liveRoom) || draft.mentions?.length) {
        if (!liveRoom) return false;
        deliveryRoom = liveRoom;
      }
    }
    const tabContext = tabComposerContext(composerContext, sessionId, draft.draft);
    const message = attachmentPrompt(draft.draft, draft.attachments, tabContext);
    const images = draft.attachments
      .filter((attachment): attachment is ComposerImageAttachment => attachment.kind === 'image')
      .map(({ data, mimeType }) => ({ type: 'image' as const, data, mimeType }));
    const contextItems: WebPluginContextItem[] = draft.attachments.flatMap((attachment) =>
      attachment.kind === 'context'
        ? [
            {
              kind: attachment.contextKind,
              source: attachment.source,
              id: attachment.contextId,
              label: attachment.name,
              content: attachment.content,
              ...(attachment.url === undefined ? {} : { url: attachment.url }),
            },
          ]
        : [],
    );
    if (tabContext !== undefined) contextItems.push(tabContext);
    const recipients = recipientIds(draft.mentions);
    if (recipients.length && (!deliveryRoom?.addressed || images.length || message.startsWith('/')))
      throw new Error(t('webDashboard.mention.failed', 'Check the conversation before retrying.'));
    // A plugin context read can change the active owner or room synchronously.
    if (composerStore.state[sessionId] !== draft || !canSubmit() || (activating && !direct && !isCurrent()))
      return false;
    const command = message.startsWith('/');
    const room = !images.length && !command ? deliveryRoom : undefined;
    if (!command && targetOperationId !== undefined && !targetOperationId) throw new Error(steerEndedMessage());
    const submissionKind = room
      ? 'room_arbitration'
      : delivery === 'queue'
        ? 'explicit_queue'
        : command
          ? 'command'
          : 'ordinary_submit';
    const clientRequestId =
      submissionKind === 'ordinary_submit'
        ? targetOperationId === undefined
          ? createComposerRequestId()
          : newClientRequestId()
        : undefined;
    const actor = clientRequestId ? composerSubmitBinding(sessionId) : undefined;
    const admitted =
      clientRequestId && actor
        ? captureComposerSubmit({ sessionId, clientRequestId, actorId: actor.actorId, submissionKind })
        : undefined;
    // A capture listener can synchronously replace the room or revoke the draft.
    if (
      admitted &&
      (actor !== composerSubmitBinding(sessionId) || composerStore.state[sessionId] !== draft || !canSubmit())
    )
      return false;
    let receiptId: string | undefined;
    let accepted: boolean;
    if (direct && sessionsStore.state.activeId !== sessionId) return false;
    if (clientRequestId && targetOperationId === undefined) {
      trackedRequest = clientRequestId;
      submittedDraftIds.set(draft, clientRequestId);
      remember(key, clientRequestId);
      saveComposerDrafts();
    }
    if (direct && clientRequestId) {
      finishWake = observeWake(sessionId, key);
      let result;
      try {
        result = await submitSavedPrompt(
          sessionId,
          { message, clientRequestId, ...(images.length && { images }) },
          canSubmit,
        );
      } catch (error) {
        if (!currentClaim() || key !== promptStorageKey(sessionId)) return false;
        if (!(error instanceof UncertainPrompt)) {
          remember(key);
          throw error;
        }
        result = await lookupSavedPrompt(sessionId, clientRequestId).catch(() => undefined);
        if (!currentClaim() || key !== promptStorageKey(sessionId)) return false;
        if (result === undefined) throw error;
        if (!result) {
          remember(key);
          throw error;
        }
      }
      if (marker(key) === clientRequestId) remember(key);
      if (!currentClaim() || key !== promptStorageKey(sessionId)) return true;
      if (!canSubmit()) return true;
      receiptId = result.receiptId;
      finishWake(receiptId);
      finishWake = undefined;
      admitted?.();
      accepted = true;
    } else
      accepted = room
        ? await deliverRoom(room, {
            kind: 'assistant',
            recipientIds: recipients,
            message,
            targetOperationId: targetOperationId ?? undefined,
          })
        : delivery === 'queue'
          ? await queueFollowUpWithAck(message, images, sessionId)
          : clientRequestId
            ? await submitMessageWithAck(
                message,
                images,
                sessionId,
                clientRequestId,
                (id) => {
                  receiptId = id;
                  if (currentClaim() && composerAccess(sessionId).writeAuthority === 'interactive') admitted?.();
                },
                targetOperationId ?? undefined,
              )
            : await submitMessageWithAck(message, images, sessionId);
    if (!currentClaim()) return accepted;
    if (!accepted && recipients.length)
      throw new Error(t('webDashboard.mention.failed', 'Check the conversation before retrying.'));
    if (!accepted) return false;
    // A late receipt cannot republish a revoked or signed-out conversation to plugins.
    if (!composerStore.state[sessionId] || composerAccess(sessionId).readAccess !== 'readable') return true;
    if ((direct && !canSubmit()) || (actor && actor !== composerSubmitBinding(sessionId))) return true;
    publishComposerSubmission({
      sessionId,
      message,
      delivery,
      submittedAt: Date.now(),
      contextItems,
      submissionKind,
      ...(clientRequestId && { clientRequestId }),
      ...(receiptId && { receiptId }),
    });
    if (!currentClaim()) return true;
    const current = composerStore.state[sessionId];
    if (current === draft && !isProtectedComposerDraft(current)) clearComposerState(sessionId);
    return true;
  } catch (error) {
    if (!currentClaim()) return false;
    applySessionFrame(sessionId, { type: 'error', message: error instanceof Error ? error.message : String(error) });
    return false;
  } finally {
    finishWake?.();
    if (trackedRequest) {
      if (!direct && marker(key) === trackedRequest) remember(key);
      if (currentClaim()) saveComposerDrafts();
    }
    release(sessionId, claim);
  }
}
