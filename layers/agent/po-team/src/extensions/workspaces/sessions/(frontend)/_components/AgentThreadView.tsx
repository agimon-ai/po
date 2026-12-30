import type { TransientTab } from '@agimon-ai/po-core/web';
import { useLocale, useT } from '@agimon-ai/po-core/web';
import {
  AgentAvatar,
  ArrowLeftIcon,
  Badge,
  Button,
  ChevronRightIcon,
  Dot,
  SendIcon,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  StatusBadge,
  Textarea,
} from '@agimon-ai/po-web-components';
import { type ReactNode, useState } from 'react';

import type { SubagentRun } from '../../../../../types/webSubagents';
import { abbreviateCwd, agentDisplay, agentRunLabel, formatTokens } from '../_lib/format';
import { isTerminalRun } from '../_lib/subagentsStore';
import { RUN_BADGE } from './RunControl';

const NOT_REPORTED = (t: (key: string, fallback: string) => string) => t('team.ui.notReported', 'Not reported');
const END_NOTE = (t: (key: string, fallback: string) => string): Readonly<Record<string, string>> => ({
  done: t('team.ui.thisRunHasFinishedStartANewRunFromAgents', 'This run has finished. Start a new run from Agents.'),
  failed: t('team.ui.thisRunFailedStartANewRunFromAgents', 'This run failed. Start a new run from Agents.'),
  stopped: t('team.ui.thisRunWasStoppedStartANewRunFromAgents', 'This run was stopped. Start a new run from Agents.'),
});

function InfoRow({ label, children }: { label: string; children: ReactNode }) {
  return (
    <div className="flex gap-3">
      <span className="w-24 shrink-0 text-sm text-po-dim">{label}</span>
      <div className="min-w-0 flex-1 break-words text-base text-po-text">{children}</div>
    </div>
  );
}

/** What the run is: the agent, what it was asked, and how it thinks. Only what the runtime recorded. */
export function RunInfo({ run }: { run?: SubagentRun }) {
  const t = useT();
  const locale = useLocale();
  const usage = [
    run?.toolCount === undefined ? undefined : t('team.ui.toolCount', '{count} tools', { count: run.toolCount }),
    run?.tokens === undefined
      ? undefined
      : t('team.ui.tokenCount', '{count} tokens', { count: formatTokens(run.tokens, locale) }),
  ]
    .filter(Boolean)
    .join(' · ');
  return (
    <>
      <InfoRow label={t('team.ui.agent', 'Agent')}>
        <span className="font-semibold text-po-hi">{run?.agent ?? NOT_REPORTED(t)}</span>
        {run?.agentDescription ? <p className="text-po-dim">{run.agentDescription}</p> : null}
        {run?.agentFilePath ? <p className="font-mono text-sm text-po-dim">{run.agentFilePath}</p> : null}
      </InfoRow>
      <InfoRow label={t('team.ui.model', 'Model')}>
        {run?.model ?? NOT_REPORTED(t)}
        {run?.model && run.modelSource === 'configured' ? (
          <span className="text-po-dim">
            {t('team.ui.configuredNotConfirmedByTheRuntime', '· configured, not confirmed by the runtime')}
          </span>
        ) : null}
      </InfoRow>
      <InfoRow label={t('team.ui.thinking', 'Thinking')}>
        <span className="capitalize">{run?.thinking ?? NOT_REPORTED(t)}</span>
      </InfoRow>
      <InfoRow label={t('team.ui.prompt', 'Prompt')}>
        {run?.promptWithheld ? (
          <span className="text-po-dim">
            {t('team.ui.withheldThisTaskWasMarkedSensitive', 'Withheld: this task was marked sensitive.')}
          </span>
        ) : (
          <pre className="max-h-72 overflow-y-auto rounded-md bg-po-deep px-3 py-2 font-sans whitespace-pre-wrap break-words">
            {run?.task || NOT_REPORTED(t)}
          </pre>
        )}
      </InfoRow>
      {run?.taskRef ? (
        <InfoRow label={t('team.ui.task', 'Task')}>
          <Badge tone="violet" size="xs" className="rounded-sm bg-po-violet/10">
            {run.taskRef}
          </Badge>
        </InfoRow>
      ) : null}
      <InfoRow label={t('team.ui.folder', 'Folder')}>
        <span className="font-mono text-sm">{run?.cwd ? abbreviateCwd(run.cwd) : NOT_REPORTED(t)}</span>
      </InfoRow>
      <InfoRow label={t('team.ui.usage', 'Usage')}>
        <span className="text-po-dim">{usage || NOT_REPORTED(t)}</span>
      </InfoRow>
    </>
  );
}

/**
 * One run's thread, read like the Conversation tab: a thin run strip, the
 * host transcript, a guidance composer while the run can hear it, and
 * read-only chips that all open the same run info. The container supplies
 * the transcript, the stop control and the real actions.
 */
export function AgentThreadView({
  run,
  gone,
  elapsed,
  stopControl,
  backTab,
  onAllAgents,
  thread,
  canSteer,
  stopping,
  guidance,
  sending,
  locked,
  error,
  notice,
  receipt,
  shortId,
  placeholder,
  onGuidanceChange,
  onSubmit,
  initialInfoOpen = false,
}: {
  /** The run as last seen; kept after it leaves the feed. */
  run?: SubagentRun;
  /** The run is no longer in the feed. */
  gone: boolean;
  elapsed?: ReactNode;
  stopControl?: ReactNode;
  backTab?: TransientTab;
  onAllAgents?: () => void;
  thread: ReactNode;
  canSteer: boolean;
  stopping: boolean;
  guidance: string;
  sending: boolean;
  locked?: boolean;
  error?: string;
  notice?: string;
  receipt?: ReactNode;
  shortId?: string;
  placeholder?: string;
  onGuidanceChange: (value: string) => void;
  onSubmit: () => void;
  initialInfoOpen?: boolean;
}) {
  const t = useT();
  const [open, setOpen] = useState(initialInfoOpen);
  const title = run
    ? agentDisplay(run).role
      ? agentRunLabel(run) + ' · ' + agentDisplay(run).role
      : agentRunLabel(run)
    : t('team.ui.agentRun', 'Agent run');
  const badge = run ? RUN_BADGE(t)[run.state] : undefined;
  const endNote =
    run && isTerminalRun(run)
      ? END_NOTE(t)[run.state]
      : run?.canSteer === false && !gone
        ? t('team.ui.thisRuntimeDoesNotTakeGuidanceWhileItRuns', 'This runtime does not take guidance while it runs.')
        : t('team.ui.guidanceIsUnavailableForThisRun', 'Guidance is unavailable for this run.');
  return (
    <div data-testid="agent-thread-panel" className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden bg-po-bg">
      <div
        data-testid="agent-thread-header"
        className="flex min-h-11 shrink-0 flex-wrap items-center gap-2.5 border-b border-po-border-soft bg-po-rail px-4 py-1.5 sm:px-6"
      >
        {onAllAgents ? (
          <Button
            variant="ghost"
            size="xs"
            data-testid="agent-thread-back"
            onClick={onAllAgents}
            className="-ml-1 shrink-0 gap-1 text-po-dim"
          >
            <ArrowLeftIcon aria-hidden className="size-3.5" />
            {backTab?.translateLabel?.(t) ?? backTab?.label ?? t('team.ui.allAgents', 'All agents')}
          </Button>
        ) : null}
        {run ? <AgentAvatar name={agentDisplay(run).name} seed={agentDisplay(run).seed} size="sm" /> : null}
        {/* Same words as the run's tab: name, then role, then the short id. */}
        <span data-testid="agent-thread-agent" className="min-w-0 shrink truncate text-base font-semibold text-po-hi">
          {title}
        </span>
        <span className="shrink-0 font-mono text-sm text-po-dim">{shortId}</span>
        {badge ? (
          <StatusBadge tone={badge.tone} data-testid="agent-thread-state" className="shrink-0">
            {stopping && run && !isTerminalRun(run) ? t('team.ui.stoppingUpper', 'STOPPING…') : badge.label}
          </StatusBadge>
        ) : null}
        <span className="min-w-0 flex-1 truncate text-sm text-po-dim">{elapsed}</span>
        {stopControl}
      </div>
      {gone ? (
        <div
          data-testid="agent-thread-gone"
          className="shrink-0 border-b border-po-border-soft px-4 py-2 text-sm text-po-dim sm:px-6"
        >
          {t(
            'team.ui.thisRunIsNoLongerListedItsThreadStaysReadable',
            'This run is no longer listed. Its thread stays readable.',
          )}
        </div>
      ) : null}
      {/* The same fluid reading column as the main conversation: it widens when the side panels close. */}
      <div className="mx-auto flex min-h-0 w-full max-w-[calc(clamp(896px,75%,1152px)+64px)] flex-1 flex-col overflow-hidden">
        <div className="flex min-h-0 min-w-0 flex-1 flex-col overflow-hidden">{thread}</div>
        <Sheet open={open} onOpenChange={setOpen}>
          <SheetContent data-testid="run-info" aria-describedby={undefined}>
            <SheetHeader closeLabel={t('team.ui.closeTheRunDetail', 'Close the run detail')}>
              <SheetTitle className="min-w-0">{title}</SheetTitle>
              {badge ? (
                <StatusBadge tone={badge.tone} className="shrink-0">
                  {badge.label}
                </StatusBadge>
              ) : null}
            </SheetHeader>
            <SheetBody aria-label={t('team.ui.runInfo', 'Run info')} className="gap-4 py-4">
              <RunInfo run={run} />
            </SheetBody>
          </SheetContent>
        </Sheet>
        {receipt}
        {canSteer ? (
          <form
            data-testid="agent-steer-composer"
            className="shrink-0 px-4 pt-2 pb-2 sm:px-6"
            onSubmit={(event) => {
              event.preventDefault();
              onSubmit();
            }}
          >
            <div className="rounded-lg border border-po-border bg-po-panel transition-colors focus-within:border-po-blue/60">
              <Textarea
                variant="bare"
                data-testid="agent-steer-input"
                aria-label={t('team.ui.steeringGuidance', 'Steering guidance')}
                rows={2}
                value={guidance}
                readOnly={sending || locked}
                disabled={stopping}
                placeholder={
                  stopping
                    ? t('team.ui.stoppingGuidancePaused', 'Stopping, guidance paused')
                    : (placeholder ??
                      t(
                        'team.ui.guideThisAgentItReadsThisAtItsNextStep',
                        'Guide this agent · it reads this at its next step',
                      ))
                }
                className="w-full px-4 pt-3 text-lg leading-relaxed"
                onChange={(event) => onGuidanceChange(event.target.value)}
                onKeyDown={(event) => {
                  if (event.key === 'Escape' && !event.nativeEvent.isComposing) {
                    const panel = event.currentTarget.closest('[data-testid="agent-thread-panel"]');
                    const cancel = panel?.querySelector<HTMLButtonElement>('[data-stop-cancel]');
                    if (cancel) {
                      event.stopPropagation();
                      cancel.click();
                      return;
                    }
                    if (!guidance && !stopping) {
                      event.stopPropagation();
                      panel?.querySelector<HTMLButtonElement>('[data-stop-action]')?.click();
                    }
                    return;
                  }
                  if (event.key !== 'Enter' || event.shiftKey || event.nativeEvent.isComposing) return;
                  event.preventDefault();
                  event.currentTarget.form?.requestSubmit();
                }}
              />
              {error ? (
                <p role="alert" data-testid="agent-steer-error" className="px-4 pt-1 text-sm text-po-red">
                  {error}
                </p>
              ) : null}
              <div className="flex flex-wrap items-center gap-3 px-4 pt-1 pb-3">
                <span
                  role="status"
                  data-testid="agent-steer-hint"
                  className="min-w-0 flex-1 break-words text-sm text-po-dim"
                >
                  {notice ?? t('team.ui.shiftEnterForANewLine', 'Shift + Enter for a new line')}
                </span>
                <Button
                  data-testid="agent-steer-submit"
                  type="submit"
                  variant="primary"
                  size="lg"
                  className="shrink-0 gap-2"
                  disabled={stopping || sending || locked || guidance.trim() === ''}
                >
                  <SendIcon className="size-4" />
                  {sending ? t('team.ui.sending', 'Sending…') : t('team.ui.send', 'Send')}
                </Button>
              </div>
            </div>
          </form>
        ) : (
          <div data-testid="agent-thread-end" className="shrink-0 px-4 pt-3 pb-2 text-sm text-po-dim sm:px-6">
            {endNote}
          </div>
        )}
        <div className="flex shrink-0 flex-wrap items-center justify-between gap-2 px-4 pb-4 sm:px-6">
          <div className="flex min-w-0 flex-wrap items-center gap-x-2.5 gap-y-1 text-sm text-po-dim">
            <span className="inline-flex min-w-0 items-center gap-1.5 text-po-text">
              <Dot tone="magenta" size="sm" />
              <span className="truncate">{run?.agent ?? t('team.ui.agent', 'Agent')}</span>
            </span>
            {run?.thinking ? (
              <>
                <span aria-hidden>·</span>
                <span className="capitalize">{run.thinking}</span>
              </>
            ) : null}
          </div>
          <Button
            variant="outline"
            size="sm"
            data-testid="run-details-toggle"
            aria-haspopup="dialog"
            aria-expanded={open}
            onClick={() => setOpen(true)}
            className="shrink-0 gap-1.5"
          >
            {t('team.ui.runDetails', 'Run details')}
            <ChevronRightIcon aria-hidden className="size-3.5" />
          </Button>
        </div>
      </div>
    </div>
  );
}
