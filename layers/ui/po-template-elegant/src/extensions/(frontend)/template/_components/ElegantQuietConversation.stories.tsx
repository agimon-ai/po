import { defineWebPlugin } from '@agimon-ai/po-core/web';
import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import {
  AlertIcon,
  Avatar,
  AvatarFallback,
  Button,
  CheckIcon,
  ChevronRightIcon,
  CloseIcon,
  EditIcon,
  Markdown,
  type MarkdownMediaReview,
  ViewableImage,
} from '@agimon-ai/po-web-components';
import {
  HOST_SLOTS,
  type HistoryEdgeState,
  installWebPlugins,
  sessionStoreFor,
  sessionsStore,
  setPagedHistory,
  type TimelineEntry,
  type ToolEntry,
} from '@agimon-ai/po-web-dashboard';
import { slotPropsFixture, storyTheme, templateRailStub } from '@agimon-ai/po-web-dashboard/testing';
import {
  seedConversationStory,
  seedSettingsStory,
  STORY_SESSION_ID,
  StoryFrame,
} from '@agimon-ai/po-web-dashboard/testing';
import {
  type ActivityEntry,
  ActivityRow,
  Composer,
  DialogOverlay,
  QuietEmpty,
  QuietTurn,
  ResponseActivitySheet,
  responseActivityStore,
  ResponseOutputs,
  TopBar,
} from '@agimon-ai/po-web-dashboard/views';
import { type ReactNode, useEffect, useState } from 'react';

import { ElegantConversation } from './ElegantConversation';
import { ElegantLayout } from './ElegantLayout';
export const meta = {
  title: 'Templates/Elegant/Quiet conversation',
  tags: ['style-system', 'mockup', 'web'],
};
export default meta;

type State = 'finished' | 'working' | 'permission' | 'failure' | 'empty' | 'empty-free';

const request = 'Simplify the bridge service exports and check that everything still works.';
const tools = [
  { name: 'grep', summary: '2 calls', detail: 'Found the bridge service exports and their callers.' },
  { name: 'read', summary: '3 calls', detail: 'bridge-service.ts · 120 lines read' },
  { name: 'find', summary: '25 results', detail: 'Located the existing service and its tests.' },
];

const outputs = ['Service diagram', 'Change summary', 'Project checks', 'Script image 1'];
const OUTPUT_IDS = { diagram: 'diagram', document: 'document', widget: 'widget', image: 'image' };
/** A screenshot-like picture, as exec returns one. */
const SCREENSHOT =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' width='360' height='640'%3E%3Crect width='360' height='640' fill='%23303446'/%3E%3Crect x='24' y='96' width='312' height='200' rx='12' fill='%23414559'/%3E%3Crect x='48' y='136' width='220' height='22' rx='4' fill='%23c6d0f5'/%3E%3Crect x='48' y='172' width='160' height='22' rx='4' fill='%23c6d0f5'/%3E%3Crect x='48' y='236' width='120' height='36' rx='18' fill='%2381c8be'/%3E%3C/svg%3E";
const LIGHT_THEME = 'po-one-light';
const DARK_THEME = 'po-nord-dark';
const RUNTIME_TURN_ID = 'quiet-fixture-turn';
const RUNTIME_TOOL = 'quiet_fixture_output';
const RUNTIME_ENTRIES = {
  request: 'fixture-request',
  interim: 'fixture-interim',
  output: 'fixture-output',
  reply: 'fixture-reply',
};
const serviceDiagram = '```mermaid\nflowchart LR\n  Exports --> Service\n  Service --> Tests\n```';
const changeSummary =
  '### Bridge service\n\n- Reused the existing service.\n- Simplified its public exports.\n- Preserved existing behavior.\n\nAll project checks passed.';

/** Story-only widget fixture, never connected to an MCP server. */
function WidgetFixture() {
  const [showChecks, setShowChecks] = useState(false);
  return (
    <div className="flex flex-col gap-4 p-4 text-base leading-relaxed text-po-text">
      <div>
        <h3 className="font-semibold text-po-hi">Project checks</h3>
        <p className="mt-1 text-po-green">All 4 checks passed</p>
      </div>
      <label className="flex items-center gap-2">
        <input
          type="checkbox"
          checked={showChecks}
          onChange={(event) => setShowChecks(event.target.checked)}
          className="accent-po-green"
        />
        Show individual checks
      </label>
      {showChecks ? (
        <ul className="space-y-1 text-po-dim">
          {['Lint', 'Types', 'Build', 'Tests'].map((check) => (
            <li key={check}>{check} · Passed</li>
          ))}
        </ul>
      ) : null}
      <p className="text-sm text-po-dim">
        Illustrative MCP widget. Production keeps the existing app sandbox and permission controls.
      </p>
    </div>
  );
}

/** Story-only stand-in for Author's footer action, which needs a live session to open its tab. */
const reviewFixture: MarkdownMediaReview = (media) => (
  <Button size="sm" variant="outline" aria-label={`Open ${media.title} in Author`} className="shrink-0 gap-1.5">
    <EditIcon aria-hidden className="size-3.5" />
    Open in Author
  </Button>
);

function StoryOutputs({ initialOutput = 0, initiallyExpanded = false }) {
  return (
    <ResponseOutputs
      initialOutput={initialOutput}
      initiallyExpanded={initiallyExpanded}
      review={reviewFixture}
      items={[
        {
          id: OUTPUT_IDS.diagram,
          title: outputs[0]!,
          content: (
            <div className="p-4 text-base leading-relaxed text-po-text">
              <Markdown text={serviceDiagram} />
            </div>
          ),
        },
        {
          id: OUTPUT_IDS.document,
          title: outputs[1]!,
          content: (
            <div className="p-4 text-base leading-relaxed text-po-text">
              <Markdown text={changeSummary} />
            </div>
          ),
        },
        { id: OUTPUT_IDS.widget, title: outputs[2]!, content: <WidgetFixture /> },
        {
          id: OUTPUT_IDS.image,
          title: outputs[3]!,
          content: (
            <ViewableImage
              src={SCREENSHOT}
              alt={outputs[3]!}
              className="max-h-48 max-w-full rounded-md border border-po-border-soft"
            />
          ),
        },
      ]}
    />
  );
}

/** Presentation target only. The host header, composer, controls and drawers are reused unchanged. */
function QuietConversationTarget({
  state,
  activityInitiallyOpen = false,
  outputInitiallySelected = 0,
  outputInitiallyExpanded = false,
}: {
  state: State;
  activityInitiallyOpen?: boolean;
  outputInitiallySelected?: number;
  outputInitiallyExpanded?: boolean;
}) {
  const [navigationOpen, setNavigationOpen] = useState(false);
  const [activityOpen, setActivityOpen] = useState(activityInitiallyOpen);
  const running = state === 'working';
  const empty = state === 'empty' || state === 'empty-free';
  const openActivity = () => setActivityOpen(true);
  const activityLink = (
    <Button variant="ghost" size="sm" onClick={openActivity} aria-haspopup="dialog" aria-expanded={activityOpen}>
      View activity <ChevronRightIcon aria-hidden className="size-3.5" />
    </Button>
  );
  return (
    <ElegantLayout
      view="conversation"
      rail={templateRailStub().rail}
      navigationOpen={navigationOpen}
      desktopActivityOpen={false}
      mobileActivityOpen={activityOpen}
      onNavigationOpenChange={setNavigationOpen}
      onDesktopActivityOpenChange={setActivityOpen}
      onMobileActivityOpenChange={setActivityOpen}
      slots={{
        header: (options) => (
          <TopBar
            {...options}
            view="conversation"
            onShowSessions={() => setNavigationOpen(true)}
            onShowActivity={openActivity}
          />
        ),
        notices: null,
        // Production's own empty state; the composer stays in its slot at the bottom.
        content: empty ? (
          <QuietEmpty profile={state === 'empty-free' ? { name: 'personal-po' } : undefined} insertStarter={() => {}} />
        ) : (
          <div
            data-testid="quiet-conversation-target"
            // Production reading column: the transcript scroller's padding, not a max-width wrapper.
            className="flex min-h-0 flex-1 flex-col gap-8 overflow-y-auto px-[max(1rem,calc((100%-clamp(896px,75%,1152px))/2))] py-6 sm:py-8"
          >
            <div className="flex justify-end">
              <p className="max-w-4/5 rounded-lg bg-po-rail px-4 py-3 text-lg leading-relaxed text-po-hi">{request}</p>
            </div>
            <div className="flex items-start gap-3">
              <Avatar className="size-9 shrink-0">
                <AvatarFallback className="bg-po-tint-green text-sm font-semibold text-po-green">Po</AvatarFallback>
              </Avatar>
              <div className="min-w-0 flex-1 pt-1.5 text-lg leading-relaxed text-po-text">
                {running ? (
                  <>
                    <output className="flex items-center gap-2">
                      <span aria-hidden className="size-2 rounded-full bg-po-green" />
                      Checking the bridge service…
                    </output>
                    <div className="mt-2">{activityLink}</div>
                  </>
                ) : state === 'permission' ? (
                  // The ask itself is the real approval dialog; the reply only says Po is waiting on it.
                  <output className="flex items-center gap-2 text-po-dim">
                    <span aria-hidden className="size-2 rounded-full bg-po-magenta" />
                    Waiting for your answer
                  </output>
                ) : state === 'failure' ? (
                  <div role="alert">
                    <p className="flex items-start gap-2 font-semibold text-po-red">
                      <AlertIcon aria-hidden className="mt-1 size-4 shrink-0" />
                      Checks could not finish.
                    </p>
                    <p className="mt-2">The test runner is unavailable. Po has not verified the changes.</p>
                    <div className="mt-2">{activityLink}</div>
                  </div>
                ) : (
                  <>
                    <p className="font-semibold text-po-hi">The bridge service exports are simpler.</p>
                    <p className="mt-3">
                      Existing behavior is unchanged.
                      <br />
                      All checks passed.
                    </p>
                    <div className="mt-4 flex flex-wrap items-center gap-2 text-sm text-po-dim">
                      <span className="flex items-center gap-1.5">
                        <CheckIcon aria-hidden className="size-3.5 text-po-green" />
                        Finished
                      </span>
                      <span aria-hidden>·</span>
                      {activityLink}
                    </div>
                  </>
                )}
                {state === 'finished' ? (
                  <StoryOutputs initialOutput={outputInitiallySelected} initiallyExpanded={outputInitiallyExpanded} />
                ) : null}
              </div>
            </div>
            {state === 'permission' ? <DialogOverlay /> : null}
          </div>
        ),
        // Production parity: the quiet composer in its slot, and no disclosure beside it.
        composer: <Composer quiet />,
        controls: null,
        activity: (
          <div className="flex h-full w-80 max-w-full flex-col bg-po-rail text-po-text sm:w-96">
            <div className="flex items-center justify-between border-b border-po-border-soft px-4 py-3">
              <h2 className="text-lg font-semibold text-po-hi">Activity</h2>
              <Button variant="ghost" size="icon-md" aria-label="Close activity" onClick={() => setActivityOpen(false)}>
                <CloseIcon aria-hidden className="size-4" />
              </Button>
            </div>
            <div className="flex-1 overflow-y-auto p-4">
              <h3 className="mb-4 text-base font-medium text-po-dim">This response</h3>
              <p className="mb-4 text-sm leading-relaxed text-po-dim">
                Illustrative tool history. Thinking is not shown.
              </p>
              {tools.map((tool, index) => (
                <details
                  key={tool.name}
                  open={activityInitiallyOpen && index === 1}
                  className="mb-2 rounded-md border border-po-border-soft bg-po-bg"
                >
                  <summary className="cursor-pointer rounded-md px-3 py-3 text-base focus-visible:outline focus-visible:outline-po-green">
                    <span className="ml-1 inline-flex items-center gap-2">
                      {running && index === tools.length - 1 ? (
                        <span className="text-po-green">Working</span>
                      ) : (
                        <CheckIcon aria-label="Completed" className="size-3.5 text-po-green" />
                      )}
                      <span className="font-mono font-medium text-po-hi">{tool.name}</span>
                      <span className="text-po-dim">· {tool.summary}</span>
                    </span>
                  </summary>
                  <div className="border-t border-po-border-soft px-3 py-3 text-base leading-relaxed">
                    <Markdown text={tool.detail} />
                  </div>
                </details>
              ))}
            </div>
          </div>
        ),
      }}
    />
  );
}

function target(
  state: State,
  scheme: 'light' | 'dark' = 'light',
  activityInitiallyOpen = false,
  outputInitiallySelected = 0,
  outputInitiallyExpanded = false,
) {
  const theme = builtinTheme(scheme === 'dark' ? DARK_THEME : LIGHT_THEME)!;
  if (typeof document !== 'undefined') applyTheme(theme, document.documentElement);
  seedSettingsStory();
  seedConversationStory({
    streaming: state === 'working',
    settled: state !== 'working',
    dialog:
      state === 'permission'
        ? {
            id: 'quiet-permission',
            method: 'confirm',
            title: 'Run the project checks?',
            message: 'This runs the local test command in this workspace.',
            options: [],
            placeholder: '',
            prefill: '',
          }
        : null,
  });
  sessionsStore.setState((value) => {
    const session = value.byId[STORY_SESSION_ID]!;
    return {
      ...value,
      byId: {
        ...value.byId,
        [STORY_SESSION_ID]: {
          ...session,
          // Attached and interactive, as a live session is, so the composer renders.
          canInteract: true,
          attach: 'attached',
          summary: {
            ...session.summary,
            name: state === 'empty' || state === 'empty-free' ? 'New session' : 'Bridge service',
            phase: state === 'working' ? 'turn' : 'idle',
          },
        },
      },
    };
  });
  return (
    <StoryFrame
      path={`/session/${STORY_SESSION_ID}`}
      className="h-screen w-screen min-w-0 bg-po-bg font-sans text-po-text"
    >
      <QuietConversationTarget
        state={state}
        activityInitiallyOpen={activityInitiallyOpen}
        outputInitiallySelected={outputInitiallySelected}
        outputInitiallyExpanded={outputInitiallyExpanded}
      />
    </StoryFrame>
  );
}

export const Playground = { render: () => target('finished') };
export const Working = { render: () => target('working') };
export const ActivityOpen = { render: () => target('finished', 'light', true) };
export const NeedsPermission = { render: () => target('permission') };
export const Failure = { render: () => target('failure') };
export const Empty = { render: () => target('empty') };
export const EmptyDark = { render: () => target('empty', 'dark') };
export const EmptyWorkspaceFree = { render: () => target('empty-free') };
export const Dark = { render: () => target('finished', 'dark') };
export const DocumentOutput = { render: () => target('finished', 'light', false, 1) };
export const McpAppOutput = { render: () => target('finished', 'light', false, 2) };
export const ExpandedOutput = { render: () => target('finished', 'light', false, 0, true) };
export const ImageOutput = { render: () => target('finished', 'light', false, 3) };
export const ExpandedImageOutput = { render: () => target('finished', 'light', false, 3, true) };
export const ExpandedImageOutputDark = { render: () => target('finished', 'dark', false, 3, true) };

/** Real template and transcript, with deterministic owner-supplied output fixtures. */
export const Runtime = {
  render: () => {
    applyTheme(builtinTheme(LIGHT_THEME)!, document.documentElement);
    seedSettingsStory();
    seedConversationStory({ settled: true });
    installWebPlugins([
      defineWebPlugin({
        id: 'quiet-fixture',
        toolRenderers: [
          {
            tools: [RUNTIME_TOOL],
            message: () => <p>Produced the response outputs.</p>,
            outputs: () => [
              {
                id: OUTPUT_IDS.diagram,
                title: outputs[0]!,
                content: (
                  <div className="p-4">
                    <Markdown text={serviceDiagram} />
                  </div>
                ),
              },
              {
                id: OUTPUT_IDS.document,
                title: outputs[1]!,
                content: (
                  <div className="p-4">
                    <Markdown text={changeSummary} />
                  </div>
                ),
              },
              { id: OUTPUT_IDS.widget, title: outputs[2]!, content: <WidgetFixture /> },
              {
                id: 'frame',
                title: 'Stateful frame fixture',
                content: (
                  <iframe
                    title="Stateful frame fixture"
                    sandbox="allow-scripts"
                    referrerPolicy="no-referrer"
                    className="h-32 w-full border-0"
                    srcDoc={
                      '<button onclick="this.textContent=\'Count \'+(++window.clicks)">Count 0</button><script>window.clicks=0</script>'
                    }
                  />
                ),
              },
            ],
          },
        ],
      }),
    ]);
    sessionStoreFor(STORY_SESSION_ID).setState((state) => ({
      ...state,
      settled: true,
      streaming: false,
      entries: [
        { kind: 'user', id: RUNTIME_ENTRIES.request, turnId: RUNTIME_TURN_ID, text: request },
        {
          kind: 'assistant',
          id: RUNTIME_ENTRIES.interim,
          turnId: RUNTIME_TURN_ID,
          text: '',
          thinking: 'PRIVATE_THINKING_MUST_NOT_RENDER',
          streaming: false,
        },
        {
          kind: 'tool',
          id: RUNTIME_ENTRIES.output,
          turnId: RUNTIME_TURN_ID,
          toolCallId: RUNTIME_ENTRIES.output,
          name: RUNTIME_TOOL,
          args: {},
          argSummary: '',
          result: { content: [], details: null },
          output: '',
          isError: false,
          running: false,
        },
        {
          kind: 'assistant',
          id: RUNTIME_ENTRIES.reply,
          turnId: RUNTIME_TURN_ID,
          text: 'The bridge service exports are simpler.\n\nExisting behavior is unchanged. All checks passed.',
          thinking: '',
          streaming: false,
        },
        {
          kind: 'settled',
          id: `settled:${RUNTIME_TURN_ID}`,
          tools: 1,
          entryIds: Object.values(RUNTIME_ENTRIES),
        },
      ],
    }));
    return (
      <StoryFrame
        path={`/session/${STORY_SESSION_ID}`}
        className="h-screen w-screen min-w-0 bg-po-bg font-sans text-po-text"
      >
        <ElegantConversation />
      </StoryFrame>
    );
  },
};

/** Exercises the first reply arriving after an app is already interactive. */
export const RuntimeWorking = {
  render: () => {
    const view = Runtime.render();
    const store = sessionStoreFor(STORY_SESSION_ID);
    const complete = store.state;
    store.setState(() => ({
      ...complete,
      settled: false,
      streaming: true,
      entries: complete.entries.filter((entry) => entry.id !== RUNTIME_ENTRIES.reply && entry.kind !== 'settled'),
    }));
    return (
      <>
        <Button className="fixed right-3 top-3 z-50" onClick={() => store.setState(() => complete)}>
          Complete reply fixture
        </Button>
        {view}
      </>
    );
  },
};

const groupedTools: ActivityEntry[] = ['load_skill', 'bash', 'read', 'read', 'bash', 'read'].map((name, index) => ({
  kind: 'tool',
  id: `grouped-${index}`,
  toolCallId: `grouped-${index}`,
  name,
  args: {},
  argSummary: '',
  result: null,
  output: '',
  isError: false,
  running: false,
}));

function groupedToolTarget(dark = false) {
  applyTheme(builtinTheme(dark ? DARK_THEME : LIGHT_THEME)!, document.documentElement);
  return (
    <div className="min-h-screen w-screen bg-po-bg p-4 font-sans text-po-text">
      <div className="mx-auto max-w-3xl space-y-6">
        <h1 className="text-lg font-semibold text-po-hi">Grouped tool activity</h1>
        {['Completed', 'Working', 'Failed', 'Status only'].map((state) => (
          <section key={state} className="space-y-2">
            <h2 className="text-sm text-po-dim">{state}</h2>
            <ActivityRow
              items={
                state === 'Status only'
                  ? []
                  : groupedTools.map((entry, index) => ({ ...entry, isError: state === 'Failed' && index === 5 }))
              }
              open={false}
              working={state === 'Working'}
              ended={state === 'Failed'}
              onToggle={() => {}}
            />
          </section>
        ))}
      </div>
    </div>
  );
}

export const GroupedTools = { render: () => groupedToolTarget() };
export const GroupedToolsDark = { render: () => groupedToolTarget(true) };

const summaryCall = (
  id: string,
  name: string,
  args: Record<string, unknown>,
  state: 'done' | 'failed' | 'running' = 'done',
): ToolEntry => ({
  kind: 'tool',
  id,
  toolCallId: id,
  name,
  args,
  argSummary: '',
  result: null,
  output: id,
  isError: state === 'failed',
  running: state === 'running',
});

/** Calls a plugin summarizes leave the compact run; the plain reads and searches around them stay folded. */
function summaryTarget(dark = false) {
  applyTheme(builtinTheme(dark ? DARK_THEME : LIGHT_THEME)!, document.documentElement);
  installWebPlugins([
    defineWebPlugin({
      id: 'story-summaries',
      toolRenderers: [
        {
          tools: ['intercom', 'ask_user_question', 'calendar_schedule', 'subagent'],
          message: () => null,
          activity: (props) => [String(props.args.summary)],
        },
        {
          tools: ['exec'],
          message: () => null,
          activity: () => ['To Release: Bridge checks passed', 'Remembered: Keep compatibility exports'],
        },
      ],
    }),
  ]);
  const say = (id: string, text: string) => ({ kind: 'assistant' as const, id, text, thinking: '', streaming: false });
  const sequence = [
    say('s1', 'I will ask the scout, then check the bridge exports.'),
    summaryCall('r1', 'read', {}),
    summaryCall('r2', 'grep', {}),
    summaryCall('i1', 'intercom', {
      summary: 'To Bea: Check the bridge exports and flag anything that could break a downstream caller',
    }),
    say('reply', 'Bea: I found two downstream callers.'),
    summaryCall('r3', 'read', {}),
    summaryCall('q1', 'ask_user_question', {
      summary: 'Asked: Which tool information should surface? Answer: Agent-to-agent messages',
    }),
    summaryCall('d1', 'subagent', { summary: 'Asked the scout to inventory bridge callers' }),
    summaryCall('x1', 'exec', {}),
    summaryCall('c1', 'calendar_schedule', { summary: 'Could not schedule the bridge review' }, 'failed'),
    summaryCall('i2', 'intercom', { summary: 'To cyrus-scout: Count the tools used last week' }, 'running'),
  ];
  return (
    <div className="min-h-screen w-screen bg-po-bg p-4 font-sans text-po-text">
      <div className="mx-auto max-w-3xl">
        <QuietTurn
          sessionId="summary-story"
          turn={{ kind: 'turn', id: 'summary-turn', entries: sequence, sequence, settled: false }}
          slotProps={slotPropsFixture().props}
          statuses={{}}
          renderEntry={(entry) => <p>{entry.kind === 'assistant' ? entry.text : entry.id}</p>}
        />
      </div>
    </div>
  );
}

export const SummarizedActivity = { render: () => summaryTarget() };
export const SummarizedActivityDark = { render: () => summaryTarget(true) };

const ACTIVITY_SESSION_ID = 'activity-runtime';
const GREP_WIRE = [
  '@file src/bridge/service.ts#Ab3dE9_x',
  '>> 12#kqv|export function createBridgeService(options: BridgeOptions) {',
  '>> 48#zpl|export const bridgeService = createBridgeService(defaults);',
  '@file src/bridge/index.ts#Qw8rT2-z',
  ">> 3#mde|export { bridgeService } from './service';",
].join('\n');
const activityCall = (
  id: string,
  name: string,
  argSummary: string,
  output: string,
  state: 'done' | 'failed' | 'running' = 'done',
) => ({
  ...summaryCall(id, name, {}, state),
  argSummary,
  output,
});
const activityEntries = (streaming: boolean): ToolEntry[] => [
  activityCall('a1', 'grep', 'bridgeService · src', GREP_WIRE),
  activityCall(
    'a2',
    'read',
    'src/bridge/service.ts',
    "@file src/bridge/service.ts#Ab3dE9_x\n   1#abc|import { defaults } from './defaults';\n   2#def|",
  ),
  activityCall('a3', 'bash', 'pnpm test bridge', 'Test runner is unavailable.', 'failed'),
  ...Array.from({ length: 6 }, (_, index) =>
    activityCall(
      `b${String(index)}`,
      'read',
      `src/bridge/part${String(index)}.ts`,
      `Read 40 lines of part${String(index)}.ts`,
    ),
  ),
  activityCall('a4', 'bash', 'pnpm typecheck', streaming ? '' : 'No type errors.', streaming ? 'running' : 'done'),
];

/** Once the sheet has pinned to the bottom, scrolls up and lands one more call, so the "New activity below" pill shows. */
function ScrolledUp({ children }: { children: ReactNode }) {
  useEffect(() => {
    const timer = setTimeout(() => {
      const body = document.querySelector<HTMLElement>('[data-testid="response-activity-sheet"] .overflow-y-auto');
      if (body === null) return;
      body.scrollTop = 0;
      body.dispatchEvent(new Event('scroll'));
      sessionStoreFor(ACTIVITY_SESSION_ID).setState((state) => ({
        ...state,
        entries: [...state.entries, activityCall('a5', 'read', 'src/bridge/defaults.ts', 'Read 12 lines')],
      }));
    }, 100);
    return () => clearTimeout(timer);
  }, []);
  return children;
}

/**
 * The real ResponseActivitySheet: docked at 1280, a modal sheet at 390. No tool plugin is installed here, so every
 * call shows the host fallback card; the live runtime capture shows the real Grep, Read and Edit cards.
 */
function activityRuntime({ dark = false, streaming = false, scrolledUp = false } = {}) {
  applyTheme(builtinTheme(dark ? DARK_THEME : LIGHT_THEME)!, document.documentElement);
  sessionsStore.setState((state) => ({ ...state, activeId: ACTIVITY_SESSION_ID }));
  sessionStoreFor(ACTIVITY_SESSION_ID).setState((state) => ({ ...state, entries: activityEntries(streaming) }));
  responseActivityStore.setState(() => ({ sessionId: ACTIVITY_SESSION_ID, kind: 'run', entryId: 'a1' }));
  const sheet = <ResponseActivitySheet />;
  return (
    <div className="flex h-screen w-screen bg-po-bg font-sans text-po-text">
      <main className="min-w-0 flex-1 p-6 text-base text-po-dim">
        Host fallback cards: no tool plugin is installed in this story.
      </main>
      {scrolledUp ? <ScrolledUp>{sheet}</ScrolledUp> : sheet}
    </div>
  );
}

export const ActivityRuntime = { render: () => activityRuntime() };
export const ActivityRuntimeDark = { render: () => activityRuntime({ dark: true }) };
export const ActivityRuntimeStreaming = { render: () => activityRuntime({ streaming: true }) };
export const ActivityRuntimeStreamingDark = { render: () => activityRuntime({ dark: true, streaming: true }) };
export const ActivityRuntimeScrolledUp = { render: () => activityRuntime({ streaming: true, scrolledUp: true }) };
export const ActivityRuntimeScrolledUpDark = {
  render: () => activityRuntime({ dark: true, streaming: true, scrolledUp: true }),
};

/* Phase E: paged history, catch-up cues, narration and stacked strips on the real Elegant conversation. */

const PAGED_TOOLS = ['grep', 'read', 'bash'] as const;
/** Six settled turns, long enough to scroll at 1280 and at 390, each folding three calls under one reply. */
function pagedTurn(index: number, streaming = false): TimelineEntry[] {
  const turnId = 'paged-turn-' + String(index);
  const ids = {
    ask: turnId + ':ask',
    reply: turnId + ':reply',
  };
  const calls = PAGED_TOOLS.map((name, call) => ({
    ...summaryCall(turnId + ':' + name, name, {}, streaming && call === PAGED_TOOLS.length - 1 ? 'running' : 'done'),
    turnId,
    argSummary: 'src/bridge/part' + String(index) + '.ts',
    output: 'Checked part ' + String(index) + '.',
  }));
  const entries: TimelineEntry[] = [
    { kind: 'user', id: ids.ask, turnId, text: 'Check bridge part ' + String(index) + ' and say what changed.' },
    ...calls,
  ];
  if (streaming) return entries;
  return [
    ...entries,
    {
      kind: 'assistant',
      id: ids.reply,
      turnId,
      text: 'Part ' + String(index) + ' keeps its exports. Nothing downstream changed, and its checks pass.',
      thinking: '',
      streaming: false,
    },
    {
      kind: 'settled',
      id: 'settled:' + turnId,
      tools: calls.length,
      entryIds: [ids.ask, ...calls.map((c) => c.id), ids.reply],
    },
  ];
}

const NARRATE_TOOL = 'narrate';
function narrationTurn(): TimelineEntry[] {
  const turnId = 'narration-turn';
  const narrate = (id: string, text: string) => ({
    ...summaryCall(id, NARRATE_TOOL, { text }),
    turnId,
  });
  const call = (id: string, name: string) => ({ ...summaryCall(id, name, {}), turnId, argSummary: 'src/bridge' });
  const entries: TimelineEntry[] = [
    { kind: 'user', id: 'n-ask', turnId, text: request },
    narrate('n-say-1', 'First I will find every caller of the bridge exports.'),
    call('n-grep', 'grep'),
    call('n-read', 'read'),
    narrate('n-say-2', 'Two callers use the old names. I will keep compatibility exports for them.'),
    call('n-edit', 'edit'),
    call('n-bash', 'bash'),
    {
      kind: 'assistant',
      id: 'n-reply',
      turnId,
      text: 'The bridge service exports are simpler.\n\nExisting behavior is unchanged. All checks passed.',
      thinking: '',
      streaming: false,
    },
  ];
  return [
    ...entries,
    { kind: 'settled', id: 'settled:' + turnId, tools: 4, entryIds: entries.map((entry) => entry.id) },
  ];
}

const STRIP =
  'flex min-h-7 max-w-full items-center gap-1.5 rounded-md border border-po-border-soft bg-po-panel/70 px-2.5 text-sm text-po-dim [@media(pointer:coarse)]:min-h-11';

/** Story stand-ins for the workflow step and environment strips, in their harmonized frame. */
const STRIP_PLUGIN = defineWebPlugin({
  id: 'story-conversation-strips',
  fills: [
    {
      slot: HOST_SLOTS.conversationStrip,
      id: 'workflow-step',
      order: 0,
      component: () => (
        <span className={STRIP}>
          <span className="font-medium text-po-hi">Release hardening</span>
          <span aria-hidden>·</span>
          <span className="min-w-0 truncate">Step 2 of 5: Verify bridge exports</span>
        </span>
      ),
    },
    {
      slot: HOST_SLOTS.conversationStrip,
      id: 'environment',
      order: 1,
      component: () => (
        <span className={STRIP}>
          <span className="font-medium text-po-hi">Environment</span>
          <span aria-hidden>·</span>
          <span className="min-w-0 truncate">staging-eu (pinned)</span>
        </span>
      ),
    },
  ],
});

const NARRATION_PLUGIN = defineWebPlugin({
  id: 'story-narration',
  toolRenderers: [
    {
      tools: [NARRATE_TOOL],
      timelinePresentation: 'message',
      message: (props) => <p className="text-lg leading-relaxed text-po-text">{String(props.args.text)}</p>,
    },
  ],
});

interface PagedOptions {
  scheme?: 'light' | 'dark';
  older?: Partial<HistoryEdgeState>;
  newer?: Partial<HistoryEdgeState>;
  /** The window is a slice of history: newer pages are not loaded. */
  detached?: boolean;
  newerActivity?: boolean;
  streaming?: boolean;
  /** Scrolls the reader up once laid out, then lands a new turn below them. */
  unread?: boolean;
  /** Scrolls the reader up once laid out, with Po still working below. */
  scrolledUp?: boolean;
  narration?: boolean;
  strips?: boolean;
}

const EDGE: HistoryEdgeState = { hasMore: false, loading: false, error: null, offline: false };

/** Scrolls the real transcript to its top, so the catch-up cue for the given state shows. */
function ReaderScrolledUp({ children, land }: { children: ReactNode; land: boolean }) {
  useEffect(() => {
    const timer = setTimeout(() => {
      const scroller = document.querySelector<HTMLElement>('[data-testid="timeline"]');
      if (scroller === null) return;
      scroller.scrollTop = 0;
      scroller.dispatchEvent(new Event('scroll'));
      if (!land) return;
      setTimeout(() => {
        sessionStoreFor(STORY_SESSION_ID).setState((state) => ({
          ...state,
          entries: [...state.entries, ...pagedTurn(7)],
        }));
      }, 100);
    }, 150);
    return () => clearTimeout(timer);
  }, [land]);
  return children;
}

function pagedConversation(options: PagedOptions = {}) {
  const { scheme = 'light', streaming = false } = options;
  applyTheme(builtinTheme(scheme === 'dark' ? DARK_THEME : LIGHT_THEME)!, document.documentElement);
  seedSettingsStory();
  seedConversationStory({ settled: !streaming, streaming });
  const plugins = [...(options.narration ? [NARRATION_PLUGIN] : []), ...(options.strips ? [STRIP_PLUGIN] : [])];
  if (plugins.length > 0) installWebPlugins(plugins);
  sessionsStore.setState((value) => {
    const session = value.byId[STORY_SESSION_ID]!;
    return {
      ...value,
      byId: {
        ...value.byId,
        [STORY_SESSION_ID]: {
          ...session,
          canInteract: true,
          attach: 'attached',
          summary: { ...session.summary, name: 'Bridge service', phase: streaming ? 'turn' : 'idle' },
        },
      },
    };
  });
  const entries = options.narration
    ? narrationTurn()
    : [1, 2, 3, 4, 5].flatMap((index) => pagedTurn(index)).concat(pagedTurn(6, streaming));
  sessionStoreFor(STORY_SESSION_ID).setState((state) => ({
    ...state,
    settled: !streaming,
    streaming,
    hasNewerHistory: options.detached === true,
    entries,
  }));
  setPagedHistory(STORY_SESSION_ID, {
    canPage: true,
    older: { ...EDGE, hasMore: !options.narration, ...options.older },
    ...(options.detached ? { newer: { ...EDGE, hasMore: true, ...options.newer } } : {}),
    newerActivityWhileDetached: options.newerActivity === true,
  });
  const view = (
    <StoryFrame
      path={'/session/' + STORY_SESSION_ID}
      className="h-screen w-screen min-w-0 bg-po-bg font-sans text-po-text"
    >
      <ElegantConversation />
    </StoryFrame>
  );
  return options.unread || options.scrolledUp ? (
    <ReaderScrolledUp land={options.unread === true}>{view}</ReaderScrolledUp>
  ) : (
    view
  );
}

/** Render at 1280x800 and 390x844, light and dark: "Load earlier" above a scrolled-back window. */
export const PagedHistory = { render: () => pagedConversation({ scrolledUp: true }) };
export const PagedHistoryDark = { render: () => pagedConversation({ scheme: 'dark', scrolledUp: true }) };
export const PagedHistoryLoading = {
  render: () => pagedConversation({ scrolledUp: true, older: { hasMore: true, loading: true } }),
};
export const PagedHistoryLoadingDark = {
  render: () => pagedConversation({ scheme: 'dark', scrolledUp: true, older: { hasMore: true, loading: true } }),
};
export const PagedHistoryError = {
  render: () => pagedConversation({ scrolledUp: true, older: { hasMore: true, error: 'Request failed' } }),
};
export const PagedHistoryErrorDark = {
  render: () =>
    pagedConversation({ scheme: 'dark', scrolledUp: true, older: { hasMore: true, error: 'Request failed' } }),
};
export const PagedHistoryOffline = {
  render: () => pagedConversation({ scrolledUp: true, older: { hasMore: true, error: 'offline', offline: true } }),
};
export const PagedHistoryOfflineDark = {
  render: () =>
    pagedConversation({
      scheme: 'dark',
      scrolledUp: true,
      older: { hasMore: true, error: 'offline', offline: true },
    }),
};
/** Scrolled up, then a new turn lands: the "New messages" divider and the "1 new message" cue. */
export const CatchUpUnread = { render: () => pagedConversation({ unread: true }) };
export const CatchUpUnreadDark = { render: () => pagedConversation({ scheme: 'dark', unread: true }) };
/** Scrolled up while Po works below: "Po is working · Jump to latest". */
export const CatchUpStreaming = { render: () => pagedConversation({ streaming: true, scrolledUp: true }) };
export const CatchUpStreamingDark = {
  render: () => pagedConversation({ scheme: 'dark', streaming: true, scrolledUp: true }),
};
/** A slice of history: "Load newer" at the bottom and "Viewing earlier history · Jump to latest". */
export const DetachedWindow = { render: () => pagedConversation({ detached: true }) };
export const DetachedWindowDark = { render: () => pagedConversation({ scheme: 'dark', detached: true }) };
/** Live activity arrived while detached: the jade "New messages · Jump to latest" cue. */
export const DetachedWindowWithNew = { render: () => pagedConversation({ detached: true, newerActivity: true }) };
export const DetachedWindowWithNewDark = {
  render: () => pagedConversation({ scheme: 'dark', detached: true, newerActivity: true }),
};
/** Narration tool calls stay inline as prose between the folded activity rows. */
export const Narration = { render: () => pagedConversation({ narration: true }) };
export const NarrationDark = { render: () => pagedConversation({ scheme: 'dark', narration: true }) };
/** Workflow step and environment strips wrap with an 8px gap above the reading column. */
export const StackedStrips = { render: () => pagedConversation({ strips: true }) };
export const StackedStripsDark = { render: () => pagedConversation({ scheme: 'dark', strips: true }) };

function OutputContinuity({ scheme }: { scheme: 'light' | 'dark' }) {
  const [page, setPage] = useState(1);
  const pages = ['Change summary', 'Project checks', 'Script image'];
  return (
    <section style={storyTheme(scheme)} className="min-h-screen w-screen bg-po-bg p-4 font-sans text-base text-po-text">
      <div className="mx-auto max-w-xl space-y-4">
        <h2 className="text-lg font-semibold">Outputs</h2>
        <div className="flex items-center justify-between gap-2">
          <Button className="min-h-11" variant="outline" disabled={!page} onClick={() => setPage(page - 1)}>
            Previous
          </Button>
          <span aria-live="polite">{page + 1} of 3</span>
          <Button className="min-h-11" variant="outline" disabled={page === 2} onClick={() => setPage(page + 1)}>
            Next
          </Button>
        </div>
        <div className="rounded-xl border border-po-border bg-po-panel p-3">
          <div hidden={page !== 1}>
            <WidgetFixture />
          </div>
          {page === 0 && <Markdown text={changeSummary} />}
          {page === 2 && <img className="max-w-full" alt={pages[2]} src={SCREENSHOT} />}
        </div>
      </div>
    </section>
  );
}
function JumpFailure({ scheme }: { scheme: 'light' | 'dark' }) {
  const [pending, setPending] = useState(false);
  return (
    <section style={storyTheme(scheme)} className="min-h-screen w-screen bg-po-bg p-4 font-sans text-base text-po-text">
      <div className="mx-auto max-w-xl space-y-4">
        <h2 className="text-lg font-semibold">Earlier messages</h2>
        <p className="text-po-dim">Message 124</p>
        <p className="text-lg">{request}</p>
        <p role="status">
          {pending ? 'Loading latest messages…' : 'Could not reach the latest messages. Your place is saved.'}
        </p>
        <Button className="min-h-11" disabled={pending} onClick={() => setPending(true)}>
          Jump to latest
        </Button>
        {pending && (
          <Button className="min-h-11" variant="outline" onClick={() => setPending(false)}>
            Show failed request
          </Button>
        )}
      </div>
    </section>
  );
}
export const WidgetStateContinuity = { render: () => <OutputContinuity scheme="light" /> };
export const WidgetStateContinuityDark = { render: () => <OutputContinuity scheme="dark" /> };
export const JumpInFlightFailureAnchor = { render: () => <JumpFailure scheme="light" /> };
export const JumpInFlightFailureAnchorDark = { render: () => <JumpFailure scheme="dark" /> };
