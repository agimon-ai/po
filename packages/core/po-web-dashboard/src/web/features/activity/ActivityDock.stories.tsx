import { defineWebPlugin } from '@agimon-ai/po-core/web';
import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import {
  ActivityIcon,
  AudioLinesIcon,
  Button,
  Dot,
  Kbd,
  RadioGroup,
  RadioGroupCard,
} from '@agimon-ai/po-web-components';
import type { CSSProperties } from 'react';

import { StoryFrame, seedStorySession, STORY_SESSION_ID } from '../../components/Story.fixture.tsx';
import { installWebPlugins, resetWebPlugins } from '../../lib/pluginRegistry.ts';
import { markSocketClosed, markUpdateRequired } from '../../stores/sessionsStore.ts';
import { setDockTab } from '../../stores/uiStore.ts';
import { ActivityDock } from './ActivityDock.tsx';
import { seedContextStory } from './context.fixture.ts';

const meta = { title: 'Web/Activity/ActivityDock', component: ActivityDock, tags: ['style-system', 'mockup'] };
export default meta;

function dock(scope?: string) {
  return (
    <StoryFrame className="flex h-screen bg-po-bg">
      <ActivityDock onClose={() => undefined} onOpenContent={() => undefined} scope={scope} />
    </StoryFrame>
  );
}

export const Playground = {
  render: () => {
    seedStorySession({ statuses: { 'story-runners': '2 running', 'story-agents': 'idle' } });
    resetWebPlugins();
    installWebPlugins([
      defineWebPlugin({
        id: 'story-activity',
        activityGroups: [
          { name: 'runners', keys: 'r l', statusKey: 'story-runners' },
          { name: 'agents', keys: 'a r', statusKey: 'story-agents' },
        ],
      }),
    ]);
    setDockTab(STORY_SESSION_ID, 'activity');
    return dock();
  },
};
/** A workflow step's tab is open, so the face shows that step's session and says so. */
export const Step = {
  render: () => {
    Playground.render();
    seedStorySession({ statuses: { 'story-runners': '2 running', 'story-agents': '1 running' } });
    return dock('diagnose step');
  },
};
export const Offline = {
  render: () => {
    const view = Playground.render();
    markSocketClosed();
    return view;
  },
};
export const UpdateRequired = {
  render: () => {
    const view = Playground.render();
    markUpdateRequired();
    return view;
  },
};
export const Context = {
  render: () => {
    seedContextStory();
    resetWebPlugins();
    setDockTab(STORY_SESSION_ID, 'context');
    return dock();
  },
};
export const Empty = {
  render: () => {
    seedStorySession();
    resetWebPlugins();
    setDockTab(STORY_SESSION_ID, 'activity');
    return dock();
  },
};

const BUSY_RUNNERS = [
  { id: 'r1', title: 'vitest · packages/modes/po-voice', detail: 'Running 48 tests', elapsed: '0:42' },
  { id: 'r2', title: 'typecheck · po-web-dashboard', detail: 'Checking workspace types', elapsed: '0:19' },
  { id: 'r3', title: 'lint · po-template-advanced', detail: 'Scanning 14 files', elapsed: '0:08' },
  { id: 'r4', title: 'build · po-web-components', detail: 'Bundling styles', elapsed: '1:05' },
  { id: 'r5', title: 'verify · edge exports', detail: 'Comparing entry points', elapsed: '0:11' },
] as const;

function PinnedVoiceDockTarget({
  dark = false,
  heightClass = 'h-[520px]',
  widthClass = 'w-[340px]',
  largeText = false,
  voiceState = 'listening',
}: {
  dark?: boolean;
  heightClass?: string;
  widthClass?: string;
  largeText?: boolean;
  voiceState?: 'listening' | 'connecting' | 'muted' | 'elsewhere';
}) {
  return (
    <StoryFrame className="flex min-h-screen items-start justify-start bg-po-bg p-4">
      <aside
        style={{
          ...(themeCssVariables(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!) as CSSProperties),
          ...(largeText ? { fontSize: '125%' } : {}),
        }}
        data-theme={dark ? 'po-nord-dark' : 'po-one-light'}
        aria-label="Activity dock target"
        className={`flex max-w-full flex-col overflow-hidden rounded-lg border border-po-border bg-po-rail text-po-text ${widthClass} ${heightClass}`}
      >
        <div className="flex shrink-0 items-center justify-between border-b border-po-border-soft px-4 py-2.5">
          <div className="flex items-center gap-3 text-sm font-semibold">
            <span className="border-b-2 border-po-green pb-0.5 text-po-hi">Activity</span>
            <span className="text-po-dim">Context</span>
          </div>
          <span className="text-2xs text-po-dim">Research</span>
        </div>

        <div
          data-testid="activity-scroll"
          className="flex min-h-0 flex-1 flex-col gap-3 overflow-y-auto px-4 pt-3 pb-4"
        >
          <section className="flex shrink-0 flex-col gap-2 rounded-lg border border-po-border-soft bg-po-panel px-3 py-3">
            <div className="flex items-center gap-2">
              <ActivityIcon aria-hidden className="size-4 shrink-0 text-po-yellow" />
              <span className="min-w-0 flex-1 truncate text-sm font-semibold text-po-hi">Runners</span>
              <span className="shrink-0 text-2xs tabular-nums text-po-yellow">5 running</span>
              <Kbd className="bg-po-bg">r l</Kbd>
            </div>
            <ul className="flex flex-col gap-2">
              {BUSY_RUNNERS.map((runner) => (
                <li
                  key={runner.id}
                  className="flex flex-col gap-0.5 rounded-md border border-po-border-soft bg-po-bg px-2.5 py-2"
                >
                  <div className="flex items-center justify-between gap-2">
                    <span className="min-w-0 truncate text-xs font-medium text-po-hi">{runner.title}</span>
                    <span className="shrink-0 text-2xs tabular-nums text-po-dim">{runner.elapsed}</span>
                  </div>
                  <span className="text-2xs text-po-dim">{runner.detail}</span>
                </li>
              ))}
            </ul>
          </section>

          <section className="flex shrink-0 flex-col gap-1 rounded-lg border border-po-border-soft px-3 py-2.5">
            <div className="flex items-center gap-2">
              <ActivityIcon aria-hidden className="size-4 shrink-0 text-po-hi" />
              <span className="min-w-0 flex-1 truncate text-sm font-semibold text-po-hi">Agents</span>
              <span className="text-2xs text-po-dim">idle</span>
              <Kbd className="bg-po-bg">a r</Kbd>
            </div>
          </section>
        </div>

        <div
          data-testid="activity-pinned"
          className="flex max-h-[45%] shrink-0 flex-col gap-3 overflow-y-auto border-t border-po-border-soft bg-po-rail px-4 pt-3 pb-4"
        >
          <section className="flex shrink-0 gap-2.5 rounded-lg border border-po-border-soft bg-po-panel px-3 py-3">
            <AudioLinesIcon
              aria-hidden
              className={`mt-0.5 size-4 shrink-0 ${voiceState === 'elsewhere' ? 'text-po-dim' : 'text-po-green'}`}
            />
            <div className="flex min-w-0 flex-1 flex-col gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <span className="min-w-0 flex-1 truncate text-sm font-semibold text-po-hi">Voice</span>
                <Kbd className="bg-po-bg">v e</Kbd>
              </div>

              <RadioGroup
                aria-label="Voice for this session"
                value="live"
                disabled={voiceState === 'elsewhere'}
                onValueChange={() => undefined}
                className="grid grid-cols-2 gap-0 rounded-md border border-po-border-soft bg-po-bg"
              >
                <RadioGroupCard
                  value="legacy"
                  className="min-h-7 border-0 bg-transparent px-2 py-1 text-center text-xs font-medium text-po-hi data-[state=checked]:text-po-green"
                >
                  Daily Work
                </RadioGroupCard>
                <RadioGroupCard
                  value="live"
                  className="min-h-7 border-0 bg-transparent px-2 py-1 text-center text-xs font-medium text-po-hi data-[state=checked]:text-po-green"
                >
                  Live
                </RadioGroupCard>
              </RadioGroup>

              <div className="flex min-w-0 items-center gap-2">
                <Dot
                  tone={
                    voiceState === 'connecting'
                      ? 'yellow'
                      : voiceState === 'muted' || voiceState === 'elsewhere'
                        ? 'muted'
                        : 'green'
                  }
                  pulse={voiceState === 'listening' || voiceState === 'connecting'}
                />
                <span className="min-w-0 flex-1 truncate text-sm font-semibold text-po-hi">
                  {voiceState === 'connecting'
                    ? 'Live connecting'
                    : voiceState === 'muted'
                      ? 'Live muted'
                      : voiceState === 'elsewhere'
                        ? 'Live in Planning'
                        : 'Live listening'}
                </span>
              </div>

              <p className="text-xs text-po-dim">
                {voiceState === 'connecting'
                  ? 'Waiting for media and session route acknowledgement.'
                  : voiceState === 'muted'
                    ? 'Microphone muted. Live stays bound to Research.'
                    : voiceState === 'elsewhere'
                      ? 'Bound to Planning. Moving Live stops it there.'
                      : 'Bound to Research.'}
              </p>

              {voiceState === 'listening' ? (
                <p className="line-clamp-2 rounded-md border border-po-border-soft bg-po-bg px-2 py-1.5 text-xs text-po-text">
                  "Where were we on the voice parity plan?"
                </p>
              ) : null}

              <div className="flex flex-wrap gap-2">
                {voiceState === 'elsewhere' ? (
                  <Button variant="primary" size="sm">
                    Move Live here
                  </Button>
                ) : (
                  <>
                    <Button variant="outline" size="sm">
                      {voiceState === 'muted' ? 'Unmute' : 'Mute'}
                    </Button>
                    <Button variant="outline" size="sm">
                      Interrupt
                    </Button>
                    <Button variant="danger-outline" size="sm">
                      End
                    </Button>
                  </>
                )}
              </div>
            </div>
          </section>
        </div>

        <div className="shrink-0 border-t border-po-border-soft bg-po-rail px-4 py-2">
          <output className="flex items-center gap-2 rounded-lg bg-po-tint-yellow px-3 py-1.5 text-xs text-po-yellow">
            <span aria-hidden className="size-2 shrink-0 rounded-full bg-current" />5 running in the background
          </output>
        </div>
      </aside>
    </StoryFrame>
  );
}

/** Target: constrained-height dock with scrolling Runners separated above height-bounded pinned Voice. */
export const PinnedVoiceConstrained = {
  render: () => <PinnedVoiceDockTarget />,
};

export const PinnedVoiceConstrainedDark = {
  render: () => <PinnedVoiceDockTarget dark />,
};

export const PinnedVoiceNarrow = {
  render: () => <PinnedVoiceDockTarget widthClass="w-[280px]" heightClass="h-[460px]" />,
};

export const PinnedVoiceElsewhere = {
  render: () => <PinnedVoiceDockTarget voiceState="elsewhere" />,
};

export const PinnedVoiceLargeText = {
  render: () => <PinnedVoiceDockTarget largeText />,
};

/** Production ActivityDock with scrolling busy runners separated above a pinned bottom voice group. */
export const PinnedVoiceProduction = {
  render: () => {
    seedStorySession({
      statuses: { 'story-runners': '5 running', 'story-agents': 'idle', 'story-voice': 'live listening' },
    });
    resetWebPlugins();
    installWebPlugins([
      defineWebPlugin({
        id: 'story-activity-pinned-production',
        activityGroups: [
          { name: 'runners', keys: 'r l', statusKey: 'story-runners' },
          { name: 'agents', keys: 'a r', statusKey: 'story-agents' },
          { name: 'voice', keys: 'v e', statusKey: 'story-voice', placement: 'bottom' },
        ],
        fills: [
          {
            slot: 'activity.runners',
            id: 'runners',
            component: () => (
              <ul className="mt-2 flex flex-col gap-2">
                {BUSY_RUNNERS.map((runner) => (
                  <li
                    key={runner.id}
                    className="flex flex-col gap-0.5 rounded-md border border-po-border-soft bg-po-bg px-2.5 py-2"
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="min-w-0 truncate text-xs font-medium text-po-hi">{runner.title}</span>
                      <span className="shrink-0 text-2xs tabular-nums text-po-dim">{runner.elapsed}</span>
                    </div>
                    <span className="text-2xs text-po-dim">{runner.detail}</span>
                  </li>
                ))}
              </ul>
            ),
          },
          {
            slot: 'activity.voice',
            id: 'voice',
            component: () => (
              <div className="mt-2 flex flex-col gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <Dot tone="cyan" pulse />
                  <span className="flex-1 truncate text-sm font-semibold text-po-cyan">talking</span>
                </div>
                <p className="text-xs text-po-dim">microphone live</p>
                <p className="line-clamp-2 rounded-md border border-po-border-soft bg-po-bg px-2 py-1.5 text-xs text-po-text">
                  Where were we on the voice parity plan?
                </p>
              </div>
            ),
          },
        ],
      }),
    ]);
    setDockTab(STORY_SESSION_ID, 'activity');
    return (
      <StoryFrame className="flex min-h-screen items-start justify-start bg-po-bg p-4">
        <div className="flex h-[520px] w-[340px] overflow-hidden rounded-lg border border-po-border bg-po-rail">
          <ActivityDock onClose={() => undefined} onOpenContent={() => undefined} />
        </div>
      </StoryFrame>
    );
  },
};
