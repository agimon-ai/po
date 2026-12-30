import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { Button, TerminalIcon, WorkflowIcon } from '@agimon-ai/po-web-components';

import { StoryFrame } from '../../components/Story.fixture.tsx';
import { SwitchNotice, ChangedMessage, SwitchHistoryRow } from './SwitchNotice';
export const meta = { title: 'Web/Session/SwitchNotice', tags: ['style-system'] };
export default meta;
function preview(phase: 'waiting' | 'compacting' | 'applying' | 'complete' | 'failed') {
  return (
    <StoryFrame className="w-full bg-po-bg">
      <SwitchNotice
        change={{
          id: 'example',
          from: { mode: ['Chat'] },
          to: { mode: ['Plan'] },
          phase,
          retryable: phase === 'failed',
        }}
        onRetry={() => undefined}
      />
    </StoryFrame>
  );
}
export const Playground = { render: () => preview('compacting') };
export const Waiting = { render: () => preview('waiting') };
export const Applying = { render: () => preview('applying') };
export const Complete = { render: () => preview('complete') };
export const Failed = { render: () => preview('failed') };

function conversation(phase: 'waiting' | 'compacting' | 'complete', dense = false) {
  return (
    <StoryFrame className="w-screen">
      <div
        ref={(root) => {
          const theme = builtinTheme('po-nord-dark');
          if (root && theme) applyTheme(theme, root);
        }}
        className="min-h-screen bg-po-bg px-4 py-6 text-sm text-po-dim"
      >
        <div className={dense ? 'min-w-0' : 'ml-12 min-w-0'}>
          <Button
            variant="ghost"
            size="sm"
            className="min-h-8 w-full min-w-0 justify-start gap-2 text-left font-normal"
          >
            <span aria-hidden className="flex shrink-0 items-center gap-2">
              <WorkflowIcon className="size-3.5" />
              <TerminalIcon className="size-3.5" />
            </span>
            <span className="min-w-0 flex-1 truncate">2 tools · exec, bash</span>
          </Button>
          <SwitchNotice
            change={{
              id: 'example',
              phase,
              from: { mode: ['help', 'goal'] },
              to: { mode: ['help'] },
              retryable: false,
            }}
          />
        </div>
      </div>
    </StoryFrame>
  );
}

export const ConversationWaiting = { tags: ['mockup'], render: () => conversation('waiting') };
export const ConversationComplete = { tags: ['mockup'], render: () => conversation('complete') };
export const ConversationCompacting = { tags: ['mockup'], render: () => conversation('compacting', true) };

function Recovery({ state }: { state: string }) {
  return (
    <StoryFrame>
      <SwitchNotice
        change={{
          id: 'example',
          phase: 'failed',
          from: { preset: ['copilot'] },
          to: { preset: ['review'] },
          retryable: state === 'held',
          held: true,
          reason: state === 'partial' ? 'The domain is no longer available.' : 'That preset is no longer available.',
          ...(state === 'partial'
            ? {
                from: { preset: ['copilot'], domains: ['development'] },
                to: { preset: ['review'], domains: ['design'] },
                actual: { preset: ['review'], domains: ['development'] },
              }
            : { actual: { preset: ['copilot'] } }),
          restored: state === 'restart',
          ...(state === 'resolved' ? { resolution: 'dismissed' } : {}),
        }}
        onRetry={() => undefined}
        onDismiss={() => undefined}
        busy={state === 'pending'}
        heldCount={2}
      />
    </StoryFrame>
  );
}
export const HeldFailure = { render: () => <Recovery state="held" /> };
export const Partial = { render: () => <Recovery state="partial" /> };
export const InterruptedNoChange = { render: () => <Recovery state="restart" /> };
export const DismissPending = { render: () => <Recovery state="pending" /> };
export const AlreadyResolved = { render: () => <Recovery state="resolved" /> };
export const ChangedElsewhereHeld = {
  render: () => (
    <StoryFrame>
      <ChangedMessage value="review" onConfirm={() => undefined} />
    </StoryFrame>
  ),
};

const historyAt = new Date(2026, 0, 1, 9, 30);
function history() {
  return (
    <StoryFrame className="w-screen">
      <div
        ref={(root) => {
          const theme = builtinTheme('po-nord-dark');
          if (root && theme) applyTheme(theme, root);
        }}
        className="flex min-h-screen flex-col gap-5 bg-po-bg px-4 py-6"
      >
        <p className="text-sm text-po-text sm:pl-12">Summarise the release notes.</p>
        <SwitchHistoryRow
          entry={{
            switchId: 'example',
            from: { mode: [] },
            to: { mode: ['plan', 'plan:high'], model: ['vertex-gemini/gemini-4-neon'], thinking: ['high'] },
          }}
          time={
            <time className="shrink-0 pt-0.5 text-sm text-po-dim tabular-nums" dateTime={historyAt.toISOString()}>
              9:30 am
            </time>
          }
        />
        <p className="text-sm text-po-text sm:pl-12">Now plan the rollout.</p>
      </div>
    </StoryFrame>
  );
}
export const HistoryRow = { render: () => history() };

function compactionFailure(canSkipCompaction: boolean, heldCount = 0) {
  return (
    <StoryFrame className="w-screen">
      <div
        ref={(root) => {
          const theme = builtinTheme('po-nord-dark');
          if (root && theme) applyTheme(theme, root);
        }}
        className="min-h-screen bg-po-bg p-4"
      >
        <div className="mx-auto max-w-3xl sm:pl-12">
          <SwitchNotice
            change={{
              id: 'compact',
              phase: 'failed',
              from: heldCount ? { preset: ['copilot'] } : { mode: [] },
              to: heldCount ? { preset: ['review'] } : { mode: ['help'] },
              held: true,
              retryable: true,
              compactionFailed: true,
              canSkipCompaction,
            }}
            heldCount={heldCount}
            onRetry={() => undefined}
            onSkip={() => undefined}
            onDismiss={() => undefined}
          />
        </div>
      </div>
    </StoryFrame>
  );
}
export const CompactionFailed = { tags: ['mockup'], render: () => compactionFailure(true) };
export const CompactionRequired = { tags: ['mockup'], render: () => compactionFailure(false, 2) };
