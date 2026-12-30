import { t, useT } from '@agimon-ai/po-core/web';
import { Button, Dot } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';

import type { SessionState, TimelineEntry } from '../../lib/sessionModel';
import { switchPending } from '../../lib/switchCue';
import type { SessionMeta } from '../../stores/sessionsStore';
import { UPDATE_REQUIRED_REASON, useRailEntry } from '../../stores/sessionsStore';
import { sessionStoreFor } from '../../stores/sessionStore';

export interface SessionActivityView {
  status: string;
  tone: 'yellow' | 'green' | 'red' | 'magenta' | 'dim';
  message: string;
}

/** What the view reads from a session, so it can be selected field by field. */
type ActivityFacts = Pick<SessionState, 'hasNewerHistory' | 'streaming' | 'entries'> & {
  compacting?: boolean;
};

function latestAssistant(entries: readonly TimelineEntry[]): TimelineEntry | undefined {
  return entries.findLast((item) => item.kind === 'assistant' && item.text.trim() !== '');
}

function latestAssistantText(entries: readonly TimelineEntry[]): string | undefined {
  const entry = latestAssistant(entries);
  return entry?.kind === 'assistant' ? entry.text : undefined;
}

function status(meta: SessionMeta | undefined, state: ActivityFacts): Pick<SessionActivityView, 'status' | 'tone'> {
  if (meta === undefined) return { status: t('webDashboard.status.unavailable', 'unavailable'), tone: 'dim' };
  // Nothing broke: the person is asked to update, so it reads rose rather than red.
  if (meta.attach === 'offline' && meta.reason === UPDATE_REQUIRED_REASON)
    return { status: t('webDashboard.status.updateRequired', 'update required'), tone: 'magenta' };
  if (meta.attach === 'refused')
    return {
      status: t('webDashboard.status.anotherCockpit', 'another cockpit holds this session'),
      tone: 'red',
    };
  if (meta.summary.dormant === true || meta.attach === 'closed')
    return { status: t('webDashboard.status.idle', 'idle'), tone: 'dim' };
  if (meta.attach === 'offline' || meta.attach === 'detached')
    return { status: t('webDashboard.status.disconnected', 'disconnected'), tone: 'red' };
  if (meta.attach === 'connecting')
    return { status: t('webDashboard.status.connecting', 'connecting'), tone: 'yellow' };
  if (meta.summary.awaitingInput)
    return { status: t('webDashboard.status.waitingForInput', 'waiting for your input'), tone: 'yellow' };
  if ((meta.summary.pendingApprovalCount ?? 0) > 0)
    return {
      status: t('webDashboard.status.waitingForYourApproval', 'waiting for your approval'),
      tone: 'magenta',
    };
  if (state.compacting) return { status: t('webDashboard.status.compacting', 'compacting'), tone: 'yellow' };
  if (meta.summary.phase !== 'idle' || (!state.hasNewerHistory && state.streaming))
    return { status: t('webDashboard.status.working', 'working'), tone: 'yellow' };
  return { status: t('webDashboard.status.idle', 'idle'), tone: 'green' };
}

/** The host's current session state, kept separate from Author request lifecycle. */
export function sessionActivity(meta: SessionMeta | undefined, state: ActivityFacts): SessionActivityView {
  return {
    ...status(meta, state),
    message: state.hasNewerHistory
      ? t('webDashboard.session.latestMessageUnavailable', 'Latest message unavailable while viewing older history.')
      : (latestAssistantText(state.entries) ??
        t('webDashboard.session.noAssistantMessage', 'No assistant message in loaded history.')),
  };
}

export function SessionActivity({
  sessionId,
  onOpenConversation,
}: {
  sessionId: string;
  onOpenConversation: () => void;
}) {
  const t = useT();
  // Only the facts shown: a tool call or an older entry changing must not re-render this.
  const store = sessionStoreFor(sessionId);
  const hasNewerHistory = useStore(store, (state) => state.hasNewerHistory);
  const streaming = useStore(store, (state) => state.streaming);
  const compacting = useStore(store, (state) => state.compacting && !switchPending(state.settingsSwitch));
  const latest = useStore(store, (state) => latestAssistant(state.entries));
  const meta = useRailEntry(sessionId);
  const activity = sessionActivity(meta, { hasNewerHistory, streaming, compacting, entries: latest ? [latest] : [] });

  return (
    <section
      data-testid="session-activity"
      aria-label={t('webDashboard.session.sessionActivityLabel', 'Session activity')}
      className="space-y-2"
    >
      <div className="flex items-center justify-between gap-2 text-sm">
        <span className="flex items-center gap-1.5 text-lg font-semibold text-po-hi">
          <Dot tone={activity.tone === 'dim' ? 'neutral' : activity.tone} />
          {t('webDashboard.session.sessionActivityHeading', 'session activity')}
        </span>
        <span className="truncate text-sm text-po-dim">{activity.status}</span>
      </div>
      <p className="max-h-[5.5rem] overflow-y-auto text-base leading-snug break-words text-po-text">
        {activity.message}
      </p>
      <Button
        variant="ghost"
        size="sm"
        className="h-auto px-0 text-po-dim hover:text-po-hi"
        onClick={onOpenConversation}
      >
        {t('webDashboard.session.openConversation', 'open conversation')}
      </Button>
    </section>
  );
}
