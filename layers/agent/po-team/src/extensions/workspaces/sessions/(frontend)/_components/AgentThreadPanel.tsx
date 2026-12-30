import { useT } from '@agimon-ai/po-core/web';
import type { TransientTab, WebPluginSlotProps } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useState } from 'react';

import type { TaskRunTarget, SubagentRun } from '../../../../../types/webSubagents';
import { readRuns } from '../_lib/catalog';
import { canControl } from '../_lib/control';
import { agentTabLabel } from '../_lib/format';
import { makeOpenRunAction } from '../_lib/openRun';
import { exactRunControl, formatRunDisplay } from '../_lib/subagentsStore';
import { isTerminalRun, subagents } from '../_lib/subagentsStore';
import { useChildRun } from '../_lib/useChildRun';
import { RunInfo, AgentThreadView } from './AgentThreadView';
import { RUN_BADGE, RunElapsed, RunControl } from './RunControl';
import { subagentsTab } from './SubagentsPanel';
import { TaskRunView } from './TaskRun';
import { useRunDetail } from './useRunHistory';

/** The tab id doubles as the URL segment, so it stays plain and unique across plugins. */
const TAB_ID_PREFIX = 'subagents-run-';

/** The temporary tab for one run; the host keeps this panel for as long as the tab is open. */
export function agentThreadTab(run: SubagentRun, origin?: TaskRunTarget): TransientTab {
  const runId = run.runId;
  return {
    // A task launch owns a return stack. Never replace a fleet thread's unsent guidance.
    id: origin?.taskContext ? `subagents-task-run-${runId}` : `${TAB_ID_PREFIX}${runId}`,
    replaceOnOpen: !!origin?.taskContext,
    presentation: 'childConversation',
    retainComposer: false,
    label: agentTabLabel(
      run,
      formatRunDisplay(run, origin ? subagents.select(subagents.store.state, origin.sessionId).runs : []).label,
    ),
    panel: (props: WebPluginSlotProps) =>
      origin && props.sessionId !== origin.sessionId ? null : (
        <AgentThreadPanel
          key={`${props.authGeneration}:${props.sessionId}:${runId}`}
          {...props}
          runId={runId}
          initialRun={origin ? run : undefined}
          returnTab={origin?.returnTab}
          taskContext={origin?.taskContext}
        />
      ),
  };
}

export const subagentOpenRunAction = makeOpenRunAction(
  (sessionId) => subagents.select(subagents.store.state, sessionId),
  readRuns,
  agentThreadTab,
);

/**
 * A run's own conversation on the host's transcript, with its live actions.
 * The run can leave the fleet feed before the reader is done; the thread and
 * what the run last reported stay, and the panel says so.
 */
export function AgentThreadPanel({
  sessionId,
  runId,
  initialRun,
  initialReceipt,
  initialInfoOpen,
  initialConfirm,
  returnTab,
  taskContext,
  canInteract,
  ownerLiveStatus,
  renderChildConversation,
  updateTransientTabLabel,
  handoffComposerDraft,
  renderThread,
  surfaceVisible,
  openTransientTab,
}: WebPluginSlotProps & {
  initialRun?: SubagentRun;
  initialInfoOpen?: boolean;
  initialReceipt?: { notice: string; held?: string };
  initialConfirm?: boolean;
  returnTab?: TaskRunTarget['returnTab'];
  taskContext?: TaskRunTarget['taskContext'];
  runId: string;
}) {
  const t = useT();
  const { loaded, runs, stopRequested, uncertain } = useStore(subagents.store, (state) =>
    subagents.select(state, sessionId),
  );
  const listed = runs.find((candidate) => candidate.runId === runId);
  const [seen, setSeen] = useState(listed);
  if (listed !== undefined && listed !== seen) setSeen(listed);
  const run = listed ?? seen ?? initialRun;
  const gone = loaded && listed === undefined && (!initialRun || seen !== undefined);
  const [guidance, setGuidance] = useState('');
  const [sending, setSending] = useState(false);
  const [error, setError] = useState<string | undefined>();
  const [notice, setNotice] = useState<string | undefined>(initialReceipt?.notice);
  const [held, hold] = useState(initialReceipt?.held);

  const host = { canInteract, ownerLiveStatus, surfaceVisible, updateTransientTabLabel };
  const live = canControl(host) && sessionId !== null && listed !== undefined && !isTerminalRun(listed);
  const stopping = stopRequested.includes(runId);
  const child = useChildRun(
    t,
    host,
    sessionId,
    run,
    run ? formatRunDisplay(run, runs) : undefined,
    (taskContext ? 'subagents-task-run-' : 'subagents-run-') + runId,
    exactRunControl,
    live,
    stopping,
    !!uncertain?.includes(runId),
  );
  const canSteer = live && listed.canSteer !== false;
  // Not a prompt frame: the web host does not know Team's slash commands and refuses prompts mid-turn.
  const submitGuidance = async (): Promise<void> => {
    const message = guidance.trim();
    if (!canSteer || stopping || !message || sending || held || !child?.steer) return;
    setSending(true);
    setError(undefined);
    setNotice(undefined);
    try {
      const result = await child.steer.send(message);
      if (result.status === 'unconfirmed') hold(message);
      if (result.status === 'rejected') {
        setError(result.error);
        return;
      }
      setGuidance('');
      if ('notice' in result) setNotice(result.notice);
    } catch {
      // The run may already have received this message. Hold it for explicit recovery instead of resending.
      hold(message);
      setGuidance('');
      setNotice(t('team.ui.control.unknown', 'Delivery is unconfirmed. Check the run before sending again.'));
    } finally {
      setSending(false);
    }
  };

  const [threadOpen, setThreadOpen] = useState(false);
  const detail = useRunDetail(
    sessionId,
    ownerLiveStatus?.authorization !== 'denied' &&
      ownerLiveStatus?.authorization !== 'unknown' &&
      taskContext &&
      !threadOpen &&
      !run?.promptWithheld &&
      run?.state !== 'failed'
      ? run
      : undefined,
    readRuns,
  );
  if (ownerLiveStatus && (ownerLiveStatus.authorization === 'denied' || ownerLiveStatus.authorization === 'unknown'))
    return null;
  if (taskContext && returnTab && run && !threadOpen && !gone)
    return (
      <TaskRunView
        run={detail ?? run}
        task={taskContext}
        onBack={() => openTransientTab(returnTab)}
        onThread={() => setThreadOpen(true)}
        handoffComposerDraft={canControl(host) ? handoffComposerDraft : undefined}
      />
    );
  if (renderChildConversation && child && run) {
    const status = RUN_BADGE(t)[run.state];
    return renderChildConversation({
      ...child,
      status: {
        label: status.label,
        tone: status.tone,
        live: !gone && !isTerminalRun(run),
        startedAt: run.startedAt,
        endedAt: run.endedAt,
      },
      details: <RunInfo run={run} />,
      back: {
        label: returnTab?.translateLabel?.(t) ?? returnTab?.label ?? t('team.activityGroup.label', 'Agents'),
        onPress: () => openTransientTab(returnTab ?? subagentsTab()),
      },
      notice: gone
        ? { tone: 'warning', text: t('team.ui.control.gone', 'This run is no longer listed.') }
        : child.notice,
    });
  }
  return (
    <AgentThreadView
      initialInfoOpen={initialInfoOpen}
      run={run}
      gone={gone}
      // A run that left the feed mid-flight stops its clock where it was last seen.
      elapsed={run ? <RunElapsed run={gone ? { ...run, endedAt: run.endedAt ?? run.lastUpdate } : run} /> : undefined}
      stopControl={
        live ? (
          <RunControl
            shortId={child?.identity.shortId}
            initialConfirm={initialConfirm}
            sessionId={sessionId}
            run={listed}
            stopping={stopping}
          />
        ) : undefined
      }
      backTab={returnTab}
      onAllAgents={sessionId !== null ? () => openTransientTab(returnTab ?? subagentsTab()) : undefined}
      thread={surfaceVisible === false ? null : renderThread(runId)}
      canSteer={canSteer}
      stopping={stopping}
      guidance={guidance}
      sending={sending}
      locked={!!held}
      error={error}
      shortId={child?.identity.shortId}
      placeholder={child?.steer?.placeholder}
      receipt={
        <>
          {child?.notice ? <output className="text-sm text-po-dim">{child.notice.text}</output> : null}
          {held ? (
            <div className="mx-4 flex shrink-0 flex-wrap items-center gap-2 rounded-lg border border-po-border bg-po-panel px-4 py-3 sm:mx-6">
              <output className="w-full text-sm text-po-hi">{notice}</output>
              <p className="max-h-24 w-full overflow-y-auto break-words text-sm text-po-dim">{held}</p>
              <Button
                variant="outline"
                type="button"
                onClick={() => {
                  setGuidance(held);
                  hold(undefined);
                  setNotice(undefined);
                }}
              >
                {t('team.ui.control.copy', 'Copy to draft')}
              </Button>
              <Button
                variant="outline"
                type="button"
                onClick={() => {
                  hold(undefined);
                  setNotice(undefined);
                }}
              >
                {t('team.ui.control.dismiss', 'Dismiss')}
              </Button>
            </div>
          ) : null}
        </>
      }
      notice={held ? undefined : notice}
      onGuidanceChange={(value) => {
        setGuidance(value);
        setError(undefined);
        setNotice(undefined);
      }}
      onSubmit={() => void submitGuidance()}
    />
  );
}
