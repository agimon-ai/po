import { Effect } from 'effect';

import type {
  PoSessionAttention,
  PoSessionAssistant,
  PoSessionGroups,
  PoSessionNotification,
} from '../exports/hubChannel';
import {
  parseStoredAssistant,
  PO_SESSION_ATTENTION_EVENT,
  PO_SESSION_GROUPS_EVENT,
  PO_SESSION_NOTIFICATION_EVENT,
} from '../exports/hubChannel';
import type { SessionLifecycle } from '../exports/sessionProtocol';
import { parsePoApprovalPrompt } from '../schemas/approval';
import {
  isPoNotificationEntryData,
  PO_IDLE_FEEDBACK_REF_KIND,
  PO_IDLE_NOTICE_INVALIDATED_FRAME,
  type PoNotificationRef,
  PO_NOTIFICATION_ENTRY_TYPE,
} from '../schemas/notification';
import {
  normalizeSessionGroupName,
  SESSION_ASSISTANT_CHANGED_FRAME,
  SESSION_GROUPS_CHANGED_FRAME,
} from '../schemas/sessionProtocol';
import { runWithHostTelemetry } from '../services/hostTelemetry';
import type { HeadlessSessionHost } from '../systems/main/types/headlessSessionHost';
import { scopeOf } from './headlessHubHelpers';
import type { HeadlessHubRegisterState } from './headlessHubRegisterState';
import type { HeadlessHubState } from './headlessHubState';

export function createHubRegisterFrames(
  hub: HeadlessHubState,
  reg: HeadlessHubRegisterState,
): Pick<HeadlessHubRegisterState, 'refreshGit' | 'publishGroups' | 'publishAttention' | 'receivePresentation'> {
  const { announceCommunicationReady, directEvents, emit, options, readGitStatus, selectedChannels, sessions } = hub;
  const { gitShell, session } = reg;
  const refreshGit = (): void => {
    if (gitShell === undefined) return;
    void readGitStatus(session.cwd, gitShell, session.environment).then(
      (git) => {
        if (hub.closed || sessions.get(session.id)?.host !== session.host) return;
        if (git?.branch === reg.current.git?.branch && git?.dirty === reg.current.git?.dirty) return;
        const { git: _previous, ...rest } = reg.current;
        reg.current = git === undefined ? rest : { ...rest, git };
        sessions.set(session.id, reg.current);
        emit({ kind: 'upsert', session: reg.current });
      },
      (error: unknown) => {
        const message = `session ${session.id} git status failed (${error instanceof Error ? error.message : String(error)})`;
        if (options.onNotice) options.onNotice(message);
        else runWithHostTelemetry(options.platform.telemetry, Effect.logWarning(message));
      },
    );
  };
  // Set by the idle check's notice while idle, apart from dialogs, so the next run clears only this.
  reg.inferredWaiting = false;
  let idleEpoch: string | undefined;
  let publishedIdleRef: PoNotificationRef | undefined;
  const publishGroups = (): void => {
    const groups: PoSessionGroups = { name: reg.current.name, groups: reg.current.groups ?? [] };
    directEvents.publish(PO_SESSION_GROUPS_EVENT, session.id, groups);
  };
  const publishAttention = (): void => {
    const attention: PoSessionAttention = {
      name: reg.current.name,
      ...(reg.current.parentSessionId === undefined ? {} : { parentSessionId: reg.current.parentSessionId }),
      phase: reg.current.phase ?? 'idle',
      awaitingInput: reg.current.awaitingInput ?? false,
      ...(reg.current.lastSettledAt === undefined ? {} : { settledAt: reg.current.lastSettledAt }),
      ...(idleEpoch === undefined ? {} : { idleEpoch }),
      ...(reg.attentionDialog === undefined ? {} : { dialog: reg.attentionDialog }),
    };
    directEvents.publish(PO_SESSION_ATTENTION_EVENT, session.id, attention);
  };
  const receivePresentation: Parameters<HeadlessSessionHost['onPresentationFrame']>[0] = (frame) => {
    if (sessions.get(session.id)?.host !== session.host) return;
    let type = typeof frame.type === 'string' ? frame.type : '';
    // A resumed durable run can predate this subscription, so its agent_start is not replayed.
    if (type === 'lifecycle_update') {
      const operation = (frame.lifecycle as SessionLifecycle | undefined)?.operation;
      if (reg.current.phase !== 'idle' || operation?.kind !== 'run' || operation.status !== 'open') return;
      type = 'agent_start';
    }
    const entry = frame.entry as { type?: unknown; id?: unknown; customType?: unknown; data?: unknown } | undefined;
    if (type === 'entry_appended' && entry?.customType === PO_NOTIFICATION_ENTRY_TYPE) {
      const data = isPoNotificationEntryData(entry.data) ? entry.data : undefined;
      const ref = data?.ref;
      const localization = ref ? session.host.takeNotificationLocalization?.(ref) : undefined;
      const entryId = entry.type === 'custom' && typeof entry.id === 'string' ? entry.id : undefined;
      if (ref?.kind === PO_IDLE_FEEDBACK_REF_KIND) {
        if (
          !entryId ||
          !data?.attention ||
          reg.current.phase !== 'idle' ||
          reg.current.awaitingInput ||
          ref.id !== idleEpoch
        )
          return;
        reg.inferredWaiting = true;
        publishedIdleRef = ref;
        reg.current = { ...reg.current, awaitingInput: true, updatedAt: new Date().toISOString() };
        sessions.set(session.id, reg.current);
        emit({ kind: 'upsert', session: reg.current });
        publishAttention();
      }
      // Only the frame is serialized by the protocol. Delivery metadata stays on this local event.
      emit({ kind: 'frame', sessionId: session.id, frame, ...(localization ? { localization } : {}) });
      if (entryId && data?.attention) {
        const notification: PoSessionNotification = { entryId, data, ...(localization ? { localization } : {}) };
        directEvents.publish(PO_SESSION_NOTIFICATION_EVENT, session.id, notification);
      }
      return;
    }
    // Streaming updates belong to the session presentation. Replicating the
    // hub's growing event list for every token makes model output quadratic.
    if (
      type !== 'agent_start' &&
      type !== 'agent_settled' &&
      type !== 'message_end' &&
      type !== 'session_info_changed' &&
      type !== SESSION_GROUPS_CHANGED_FRAME &&
      type !== SESSION_ASSISTANT_CHANGED_FRAME &&
      type !== 'extension_ui_request' &&
      type !== 'extension_ui_answered'
    )
      return;
    const now = new Date().toISOString();
    const phase = type === 'agent_start' ? 'turn' : type === 'agent_settled' ? 'idle' : reg.current.phase;
    const phaseChanged = phase !== reg.current.phase;
    const method = typeof frame.method === 'string' ? frame.method : '';
    const dialog = type === 'extension_ui_request' && ['select', 'confirm', 'input', 'editor'].includes(method);
    const awaitingInput = dialog
      ? true
      : type === 'extension_ui_answered' || type === 'agent_settled' || (type === 'agent_start' && reg.inferredWaiting)
        ? false
        : reg.current.awaitingInput;
    if (dialog || type === 'extension_ui_answered' || type === 'agent_settled' || type === 'agent_start')
      reg.inferredWaiting = false;
    const invalidated = type === 'agent_start' ? publishedIdleRef : undefined;
    if (type === 'agent_start') {
      idleEpoch = undefined;
      publishedIdleRef = undefined;
    } else if (type === 'agent_settled') {
      idleEpoch ??= crypto.randomUUID();
    }
    const groups =
      type === SESSION_GROUPS_CHANGED_FRAME && Array.isArray(frame.groups)
        ? [
            ...new Set(
              frame.groups
                .filter((group): group is string => typeof group === 'string')
                .map(normalizeSessionGroupName)
                .filter((group) => group !== ''),
            ),
          ]
        : reg.current.groups;
    const assistantChange =
      type === SESSION_ASSISTANT_CHANGED_FRAME && typeof frame.revision === 'number'
        ? { bot: parseStoredAssistant(frame.bot), botRevision: frame.revision }
        : undefined;
    const name = type === 'session_info_changed' && typeof frame.name === 'string' ? frame.name : reg.current.name;
    const groupStateChanged = name !== reg.current.name || groups !== reg.current.groups;
    reg.current = {
      ...reg.current,
      ...(assistantChange === undefined
        ? {}
        : { botRevision: assistantChange.botRevision, bot: assistantChange.bot as PoSessionAssistant | undefined }),
      name,
      ...(groups === undefined ? {} : { groups }),
      updatedAt: now,
      phase,
      phaseSince: phaseChanged ? now : reg.current.phaseSince,
      everPrompted: type === 'agent_start' || type === 'agent_settled' ? true : reg.current.everPrompted,
      awaitingInput,
      ...(type === 'agent_settled' ? { lastSettledAt: now } : {}),
    };
    sessions.set(session.id, reg.current);
    if (reg.registered && groupStateChanged) publishGroups();
    emit({ kind: 'upsert', session: reg.current });
    if (assistantChange !== undefined) {
      for (const { source } of selectedChannels(reg.current)) source.sessionBotChanged?.(scopeOf(reg.current));
    }
    const approval = dialog ? parsePoApprovalPrompt(frame.approval) : undefined;
    if (dialog) {
      reg.attentionDialog =
        typeof frame.id === 'string' && typeof frame.title === 'string'
          ? {
              id: frame.id,
              title: frame.title,
              ...(typeof frame.message === 'string' ? { message: frame.message } : {}),
              ...(frame.purpose === 'feedback' ? { purpose: 'feedback' as const } : {}),
              ...(approval === undefined ? {} : { approval }),
            }
          : undefined;
    } else if (type === 'extension_ui_answered' || type === 'agent_settled') {
      reg.attentionDialog = undefined;
    }
    publishAttention();
    if (invalidated) {
      emit({
        kind: 'frame',
        sessionId: session.id,
        frame: { type: PO_IDLE_NOTICE_INVALIDATED_FRAME, ref: invalidated },
      });
    }
    // A new shared group makes new peers: tell both sides, as a fresh endpoint would be told.
    if (type === SESSION_GROUPS_CHANGED_FRAME) announceCommunicationReady(session.id);
    // Only the prompt text travels: options and defaults stay with the focused presentation.
    if (dialog) {
      const text = (key: string) => (typeof frame[key] === 'string' ? { [key]: frame[key] } : {});
      emit({
        kind: 'frame',
        sessionId: session.id,
        frame: {
          type,
          ...text('id'),
          method,
          ...text('title'),
          ...text('message'),
          ...(frame.purpose === 'feedback' ? { purpose: 'feedback' } : {}),
          ...(approval === undefined ? {} : { approval }),
        },
      });
    }
    if (type === 'agent_settled') refreshGit();
  };
  return { refreshGit, publishGroups, publishAttention, receivePresentation };
}
