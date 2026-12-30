/*
 * Plain CSF objects; the style-system renderer resolves the default export by looking for a bare
 * `const meta`. The conversation is the web Elegant quiet-conversation fixture on the phone journal
 * shape. Render with `-a packages/clients/po-native`.
 *
 * Appearance approved 2026-11-09; the baseline images are in
 * tmp/design-evidence/elegant-native-session-2026-11-09. Real-device behavior is not covered by that approval.
 * Updated activity renders approved in feedback 5135f9c2-8167-44fb-ae06-957a3c92fdd9.
 * Approved images: tmp/design-evidence/elegant-native-activity-grouping-2026-12-12.
 */
import {
  Button,
  Panel,
  PanelHeader,
  PanelBody,
  Textarea,
  PoNativeProvider,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
} from '@agimon-ai/po-native-components';
import { type TimelineEntry, TimelineItem } from '@agimon-ai/po-native-dashboard';
import {
  sessionStoreFor,
  setPagedHistory,
  type TimelineEntry as DashboardEntry,
} from '@agimon-ai/po-web-dashboard/core';
import { type ComponentProps, type ReactNode, useState, useEffect } from 'react';
import { View } from 'react-native';
import { UnistylesRuntime } from 'react-native-unistyles';

import { ActivityTimeline, ElegantSession } from './ElegantSession.native';
import face from './moth-face.png';
import { ResponseOutputs } from './ResponseOutputs.native';

const noop = () => {};
/** 2026-10-18 09:41 local, so the times read the same on every render on this machine. */
const AT = new Date(2026, 9, 18, 9, 41).getTime();
const MINUTE = 60_000;
const PO = { name: 'Po', initials: 'PO' };

const ASK: TimelineEntry = {
  id: 'u1',
  role: 'user',
  text: 'Simplify the bridge service exports and check that everything still works.',
  timestamp: AT,
};
const call = (id: string, text: string, state: 'done' | 'failed' | 'running', at = 1): TimelineEntry => ({
  id,
  role: 'tool',
  toolName: 'bash',
  text,
  timestamp: AT + at * MINUTE,
  payload: { running: state === 'running', isError: state === 'failed' },
});
const say = (id: string, text: string, at: number): TimelineEntry => ({
  id,
  role: 'assistant',
  text,
  author: PO,
  timestamp: AT + at * MINUTE,
});

const FOLDED: TimelineEntry[] = [
  ASK,
  say('a1', 'Checking the bridge service first.', 1),
  { ...call('t1', 'rg "export" src/bridge', 'done'), toolName: 'grep', activityGroupId: 'span-1' },
  { ...call('t2', 'pnpm vitest run tests/bridge.test.ts\n1 failed, 11 passed', 'failed'), activityGroupId: 'span-2' },
  call('t3', 'pnpm vitest run tests/bridge.test.ts\n12 passed', 'done', 2),
  say('a2', 'The bridge service exports are simpler.\n\nExisting behavior is unchanged. All checks passed.', 3),
  { id: 's1', role: 'settled', text: '', tools: 3, timestamp: AT + 3 * MINUTE },
];
const WORKING: TimelineEntry[] = [
  ASK,
  say('a1', 'Checking the bridge service first.', 1),
  { ...call('t1', 'rg "export" src/bridge', 'done'), toolName: 'grep', activityGroupId: 'span-1' },
  { ...call('failed', 'pnpm vitest run tests/bridge.test.ts\n1 failed', 'failed', 1), activityGroupId: 'span-2' },
  call('t2', 'pnpm vitest run tests/bridge.test.ts', 'running', 2),
];
const NOTICES: TimelineEntry[] = [
  ASK,
  call('t1', 'rg "export" src/bridge', 'done'),
  call('t2', 'pnpm vitest run tests/bridge.test.ts\n12 passed', 'done', 2),
  say('a1', 'The bridge service exports are simpler.', 3),
  { id: 'n1', role: 'notice', text: 'Conversation context compacted.', tone: 'info', timestamp: AT + 3 * MINUTE },
  {
    id: 'n2',
    role: 'notice',
    text: 'Po autocompact summarization pass 1 failed: Provider unavailable',
    tone: 'error',
    timestamp: AT + 4 * MINUTE,
  },
];
const FAILURE: TimelineEntry[] = [
  ASK,
  say('a1', 'Running the checks.', 1),
  call('t1', 'rg "export" src/bridge', 'done'),
  call('t2', 'pnpm vitest run tests/bridge.test.ts\nError: test runner unavailable', 'failed', 2),
];
/** A 160x90 bar chart, small enough to inline, so the gallery renders the same picture every time. */
const CHART_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAAKAAAABaCAIAAACwpMoFAAAA5klEQVR42u3cMQ3AMAxFQTMKtZIIjwLoWFAdOwRAMWSwZNUnPQDWv92x3kc/LkwAWIAFWIAFWIAFGLAAC7AAC7AAC3B+Yx5JAQYMGLAACzBgwIABAwYMGDBgwIAFWIABAwYMGDBgwIABC7AA91sWMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAEDBgwYMGDAgAGXA7YsYMCAAQN2BmBnAAYMGLBlAQMGDBiwMwA7AzBgwIAtC9iygAEDBgzYGYAB7wDf16nieSfcOsCABViABViABViAO/UBSz6vvn7LFSsAAAAASUVORK5CYII=';
const OUTPUTS: TimelineEntry[] = [
  ASK,
  say('a1', 'Rendering the bridge status page to check it.', 1),
  {
    id: 'x1',
    role: 'tool',
    toolName: 'exec',
    text: 'Rendered two views and wrote a summary.',
    timestamp: AT + 2 * MINUTE,
    payload: {
      toolCallId: 'x1',
      running: false,
      isError: false,
      result: {
        content: [
          { type: 'text', text: '## Bridge exports\n\n- Three unused exports removed\n- All 12 bridge tests pass' },
        ],
        details: {
          calls: [
            {
              name: 'design.componentVisual',
              ok: true,
              ms: 840,
              result: { content: [{ type: 'image', mimeType: 'image/png', data: CHART_PNG }] },
            },
            {
              name: 'browser.screenshot',
              ok: true,
              ms: 420,
              result: { content: [{ type: 'image', mimeType: 'image/png', data: CHART_PNG }] },
            },
          ],
        },
      },
    },
  },
  say('a2', 'The status page renders as before. The summary and both views are below.', 3),
  { id: 's1', role: 'settled', text: '', tools: 1, timestamp: AT + 3 * MINUTE },
];
/** The approved sheet's run: six calls across two minutes, one failure. */
const tool = (id: string, toolName: string, argSummary: string, at: number, output = 'ok', isError = false) => ({
  id,
  role: 'tool' as const,
  toolName,
  text: output,
  timestamp: AT + at * MINUTE,
  payload: { argSummary, output, running: false, isError },
});
const RUN: TimelineEntry[] = [
  tool('r1', 'bash', 'git status --ignored', 0),
  tool(
    'r2',
    'bash',
    'ls -la packages/core/po-runtime',
    0,
    'ls: packages/core/po-runtime: No such file or directory',
    true,
  ),
  tool('r3', 'bash', 'ls packages/core/po-core', 0),
  tool('r4', 'grep', "from '@agimon-ai/po-core'", 1),
  tool('r5', 'bash', 'git diff d34e624f6', 1),
  tool('r6', 'read', '/private/var/folders/nx/runner-Q5mK.log', 1),
];
/** iPhone 17 Pro in points, so rows wrap the way they will on the phone. */
function PhoneFrame({ children, scheme }: { children: ReactNode; scheme: 'light' | 'dark' }) {
  // The native-app preset pins dark, so a light review pins the theme here instead.
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={{ width: 402, height: 852 }}>{children}</View>
    </PoNativeProvider>
  );
}

function Session({
  scheme,
  entries,
  running,
}: {
  scheme: 'light' | 'dark';
  entries: TimelineEntry[];
  running?: boolean;
}) {
  return (
    <PhoneFrame scheme={scheme}>
      <ElegantSession sessionId="s1" entries={entries} onSend={noop} composer={{ running, onAbort: noop }} />
    </PhoneFrame>
  );
}

/** A 180x390 phone screenshot, taller than it is wide, as most pictures a run returns on the phone are. */
const SCREEN_PNG =
  'iVBORw0KGgoAAAANSUhEUgAAALQAAAGGCAIAAABdajx3AAADvElEQVR42u3csQ3CMBBAUfahoaHKAihdaposxAJps0GGYQRLrrwCXSqkSHAyJnnSn8D3mssJTudLJ73t5AkEh+AQHIJDcAgOwSE4BIfgkOAQHIJDcKhZHCmXnWXwcMABBxxwwAEHHHDAAQcccMDhI5jgkOAQHIJDcAgOwSE4BIfgEByCQ4JDcAgOtYDj2t20s+AQHIJDcAgOwSE4BIfggAOOGBz7+7HkN8EBBxxwwAEHHHDAAQccVlnBITgEh+AQHILDU8IBBxzROKZ5UYXgEByCQ3CYHByyrcABBxxwwCE4BIfgkNuKbxVwCA7BAQcccMBhW7GtwCE4BIfgEByCQ3AIDsGxheP+eDaY8cMBBxxwwAEHHHDAAQcccMABBxxwwAEHHHAIDjgc3gSH4BAcgkNwCA444IADDjgEh2rj0DGDQ3AIDsEhOASH4BAcgkNwCA7J4U2usoJDcAgOwSE4BIfgEBxwwBGJI+WiNTjggAMOOOCAAw444IDDKis4BIfgEByCQ3B4SjjggCMaxzQvqhAcgkNwCA6Tg0O2FTjggAMOOASH4BAcclvxrQIOwSE44IADDjhsK7YVOASH4BAcgkNwCA7BITi2cPTD2GDGDwcccMABBxxwwAEHHHDAAQcccMABBxxwwCE44HB4ExyCQ3AIDsEhOOCAAw444BAcqo1DxwwOwSE4BIfgEByCQ3AIDsEhOCSHN7nKCg7BITgEh+AQHIJDcMABRySOlIvW4IADDjjggAMOOOCAAw6rrOAQHIJDcAgOweEp4YADjmgc07yoQnAIDsEhOEwODtlW4IADDjjgEByCQ3DIbcW3CjgEh+CAAw444LCt2FbgEByCQ3AIDsEhOASH4NjC0Q9jgxk/HHDAAQcccMABBxxwwAEHHHDAAQcccMABh+CAw+FNcAgOwSE4BIfggAMOOOCAQ3CoNg4dMzgEh+AQHIJDcAgOwSE4BIfgkBze5CorOASH4BAcgkNwCA7BAQcckThSLlqDAw444IADDjjggAMOOKyygkNwCA7BITgEh6eEAw44onFM86IKwSE4BIfgMDk4ZFuBAw444IBDcAgOwSG3Fd8q4BAcggMOOOCAw7ZiW4FDcAgOwSE4BIfgEByCYwtHP4wNZvxwwAEHHHDAAQcccMABBxxwwAEHHHDAAQccggMOhzfBITgEh+AQHIIDDjjggAMOwaHaOHTM4BAcgkNwCA7BITgEh+AQHIJD+gzHr/4p3HjggAMOOOCAAw444BAcEhyCQ3AIDsEhOASH/r4Xzp//emzEWD0AAAAASUVORK5CYII=';

/** The gallery's sheet, opened with Author installed: so a picture offers its canvas. */
function Expanded({ scheme }: { scheme: 'light' | 'dark' }) {
  const author = {
    version: 1,
    createImageTab: async () => ({ id: 'author-image', label: 'Picture', panel: () => null }),
  };
  const host = {
    sessionId: 's1',
    slotData: (slot: { parse?: (input: unknown) => unknown }) => {
      const data = slot.parse?.(author) ?? null;
      return data === null ? [] : [{ data }];
    },
    openTransientTab: noop,
    openTab: noop,
  } as unknown as ComponentProps<typeof ResponseOutputs>['host'];
  return (
    <PhoneFrame scheme={scheme}>
      <ResponseOutputs
        host={host}
        initialOutput={1}
        initiallyExpanded
        items={[
          { id: 'i1', title: 'Component visual', image: { data: CHART_PNG, mimeType: 'image/png' } },
          { id: 'i2', title: 'Screenshot', image: { data: SCREEN_PNG, mimeType: 'image/png' } },
        ]}
      />
    </PhoneFrame>
  );
}

/** The Activity sheet as it opens over the session: the same sheet chrome ElegantSession renders. */
function ActivitySheet({ scheme }: { scheme: 'light' | 'dark' }) {
  return (
    <PhoneFrame scheme={scheme}>
      <ElegantSession sessionId="s1" entries={FOLDED} onSend={noop} composer={{ onAbort: noop }} />
      <Sheet open onOpenChange={noop}>
        <SheetContent>
          <SheetHeader>
            <SheetTitle>Activity</SheetTitle>
          </SheetHeader>
          <SheetBody>
            <ActivityTimeline items={RUN} builtIn={(entry) => <TimelineItem entry={entry} />} />
          </SheetBody>
        </SheetContent>
      </Sheet>
    </PhoneFrame>
  );
}
const SUMMARY_LINES: Readonly<Record<string, readonly string[]>> = {
  intercom: ['To Bea: Check the bridge service exports and flag anything that would break a downstream caller.'],
  ask_user_question: ['Keep the compatibility export? Yes'],
  subagent: ['Asked the scout to inventory bridge callers'],
  exec: ['To Release: Bridge checks passed', 'Remembered: Keep compatibility exports'],
  calendar_schedule: ['Could not schedule the bridge review'],
};

const SUMMARIES: TimelineEntry[] = [
  ASK,
  call('st1', 'Search for bridge exports', 'done'),
  { ...tool('st2', 'intercom', 'send to Bea', 1), payload: { toolCallId: 'st2', running: false, isError: false } },
  { ...say('st3', 'I found two downstream callers.', 2), author: { name: 'Bea', initials: 'BE' } },
  { ...tool('st4', 'ask_user_question', 'Keep the compatibility export?', 3) },
  { ...tool('st5', 'subagent', 'inventory bridge callers', 4) },
  { ...tool('st6', 'exec', 'send and remember', 5), payload: { toolCallId: 'st6', running: true, isError: false } },
  { ...tool('st7', 'calendar_schedule', 'schedule a review', 6, 'Date not available', true) },
];

function SummarySession({ scheme }: { scheme: 'light' | 'dark' }) {
  return (
    <PhoneFrame scheme={scheme}>
      <ElegantSession
        sessionId="s-summary"
        entries={SUMMARIES}
        onSend={noop}
        composer={{ running: true, onAbort: noop }}
        sessionToolRenderer={(_sessionId, name) =>
          Object.hasOwn(SUMMARY_LINES, name)
            ? {
                tools: [name],
                activity: () => SUMMARY_LINES[name] ?? [],
                message: ({ toolCallId }) => (
                  <TimelineItem
                    entry={{
                      id: toolCallId,
                      role: 'tool',
                      toolName: name,
                      text: SUMMARY_LINES[name]?.join('\n') ?? '',
                    }}
                  />
                ),
              }
            : undefined
        }
      />
    </PhoneFrame>
  );
}

const meta = {
  title: 'Templates/Elegant/Native session',
  component: ElegantSession,
  tags: ['style-system', 'native'],
};

export default meta;
export const Playground = { render: () => <Session scheme="dark" entries={FOLDED} /> };
export const FoldedLight = { render: () => <Session scheme="light" entries={FOLDED} /> };
export const FoldedDark = { render: () => <Session scheme="dark" entries={FOLDED} /> };
export const WorkingLight = { render: () => <Session scheme="light" entries={WORKING} running /> };
export const WorkingDark = { render: () => <Session scheme="dark" entries={WORKING} running /> };
export const NoticesLight = { render: () => <Session scheme="light" entries={NOTICES} /> };
export const NoticesDark = { render: () => <Session scheme="dark" entries={NOTICES} /> };
export const FailureLight = { render: () => <Session scheme="light" entries={FAILURE} /> };
export const FailureDark = { render: () => <Session scheme="dark" entries={FAILURE} /> };
export const OutputsLight = { render: () => <Session scheme="light" entries={OUTPUTS} /> };
export const OutputsDark = { render: () => <Session scheme="dark" entries={OUTPUTS} /> };
export const OutputsExpandedLight = { render: () => <Expanded scheme="light" /> };
export const OutputsExpandedDark = { render: () => <Expanded scheme="dark" /> };
export const EmptyLight = { render: () => <Session scheme="light" entries={[]} /> };
export const EmptyDark = { render: () => <Session scheme="dark" entries={[]} /> };
export const ActivitySheetLight = { render: () => <ActivitySheet scheme="light" /> };
export const ActivitySheetDark = { render: () => <ActivitySheet scheme="dark" /> };
export const ActivitySummariesLight = { render: () => <SummarySession scheme="light" /> };
export const ActivitySummariesDark = { render: () => <SummarySession scheme="dark" /> };

export const ComposerWorking = {
  render: () => (
    <PhoneFrame scheme="dark">
      <ElegantSession
        sessionId="s1"
        entries={WORKING}
        onSend={noop}
        crew={{ name: 'Moth', icon: face }}
        composer={{
          running: true,
          onAbort: noop,
          preset: 'copilot',
          onOpenOptions: noop,
          completion: { commands: [], searchFiles: async () => [] },
        }}
      />
    </PhoneFrame>
  ),
};

/* Phase E: the busy activity spinner, paged history, catch-up and a detached window on the phone. */

/** A run still going: the grouped row shows the jade spinner and stays a 44pt target. */
const BUSY: TimelineEntry[] = [
  ASK,
  say('a1', 'Checking every bridge caller before I change anything.', 1),
  { ...call('b1', 'rg "bridgeService" src', 'done'), toolName: 'grep', activityGroupId: 'span-busy' },
  { ...call('b2', 'src/bridge/service.ts', 'done'), toolName: 'read', activityGroupId: 'span-busy' },
  { ...call('b3', 'src/bridge/index.ts', 'done'), toolName: 'read', activityGroupId: 'span-busy' },
  { ...call('b4', 'pnpm vitest run tests/bridge.test.ts', 'running', 2), activityGroupId: 'span-busy' },
];

const PAGED_SESSION = 's-paged';
/** Dashboard turns as a paged reader holds them, long enough to scroll on the phone. */
function pagedTurn(index: number): DashboardEntry[] {
  const turnId = 'paged-' + String(index);
  const tools = ['grep', 'read'].map((name): DashboardEntry => ({
    kind: 'tool',
    id: turnId + ':' + name,
    turnId,
    toolCallId: turnId + ':' + name,
    name,
    args: {},
    argSummary: 'src/bridge/part' + String(index) + '.ts',
    result: null,
    output: 'Checked part ' + String(index) + '.',
    isError: false,
    running: false,
  }));
  return [
    { kind: 'user', id: turnId + ':ask', turnId, text: 'Check bridge part ' + String(index) + '.' },
    ...tools,
    {
      kind: 'assistant',
      id: turnId + ':reply',
      turnId,
      text: 'Part ' + String(index) + ' keeps its exports and its checks pass.',
      thinking: '',
      streaming: false,
    },
  ];
}

interface StoryDom {
  document: { querySelector(selector: string): { scrollTop: number; dispatchEvent(event: unknown): boolean } | null };
  Event: new (type: string) => unknown;
}

/** Scrolls the transcript up once laid out, then lands a new turn below the reader. */
function ReaderScrolledUp({ children }: { children: ReactNode }) {
  useEffect(() => {
    // react-native-web only: the story renders in a browser, where the list is a scrolling element.
    const web = globalThis as unknown as Partial<StoryDom>;
    if (web.document === undefined || web.Event === undefined) return;
    const { document, Event } = web as StoryDom;
    const timer = setTimeout(() => {
      const list = document.querySelector('[aria-label="Transcript"]');
      if (list === null) return;
      list.scrollTop = 0;
      list.dispatchEvent(new Event('scroll'));
      setTimeout(() => {
        sessionStoreFor(PAGED_SESSION).setState((state) => ({
          ...state,
          entries: [...state.entries, ...pagedTurn(9)],
        }));
      }, 150);
    }, 200);
    return () => clearTimeout(timer);
  }, []);
  return children;
}

function PagedSession({ mode }: { mode: 'paged' | 'unread' | 'detached' }) {
  sessionStoreFor(PAGED_SESSION).setState((state) => ({
    ...state,
    entries: [1, 2, 3, 4, 5, 6, 7, 8].flatMap(pagedTurn),
    hasNewerHistory: mode === 'detached',
  }));
  setPagedHistory(PAGED_SESSION, {
    canPage: true,
    older: { hasMore: true, loading: false, error: null, offline: false },
    ...(mode === 'detached' ? { newer: { hasMore: true, loading: false, error: null, offline: false } } : {}),
    newerActivityWhileDetached: mode === 'detached',
  });
  const view = (
    <PhoneFrame scheme="dark">
      <ElegantSession sessionId={PAGED_SESSION} onSend={noop} composer={{ onAbort: noop }} />
    </PhoneFrame>
  );
  return mode === 'unread' ? <ReaderScrolledUp>{view}</ReaderScrolledUp> : view;
}

export const BusySpinnerDark = { tags: ['mockup'], render: () => <Session scheme="dark" entries={BUSY} running /> };
export const BusySpinnerLight = { tags: ['mockup'], render: () => <Session scheme="light" entries={BUSY} running /> };
/** "Load earlier" heads a scrolled-back window. */
export const PagedHistoryDark = { tags: ['mockup'], render: () => <PagedSession mode="paged" /> };
/** Scrolled up, then a new turn lands: the "1 new message" cue. */
export const CatchUpUnreadDark = { tags: ['mockup'], render: () => <PagedSession mode="unread" /> };
/** A slice of history with newer activity: the jade "New messages" cue over the list. */
export const DetachedDark = { tags: ['mockup'], render: () => <PagedSession mode="detached" /> };

// Keep one local editor mounted as the reader visits the adjacent document.
function WidgetGallery({ scheme }: { scheme: 'light' | 'dark' }) {
  const [next, setNext] = useState(false);
  return (
    <PhoneFrame scheme={scheme}>
      <Panel>
        <PanelHeader>{next ? '2 of 2 · Verification' : '1 of 2 · Release notes'}</PanelHeader>
        <View style={next ? gallery.hidden : undefined}>
          <Textarea accessibilityLabel="Release notes" defaultValue="Pairing now checks the QR revision." />
        </View>
        {next ? <PanelBody>All 12 pairing checks passed.</PanelBody> : null}
        <View style={gallery.steps}>
          <Button variant="ghost" disabled={!next} onPress={() => setNext(false)}>
            Previous
          </Button>
          <Button variant="ghost" disabled={next} onPress={() => setNext(true)}>
            Next
          </Button>
        </View>
      </Panel>
    </PhoneFrame>
  );
}
const gallery = {
  steps: { flexDirection: 'row', justifyContent: 'space-between' },
  hidden: { display: 'none' },
} as const;
export const WidgetStateContinuity = { tags: ['mockup'], render: () => <WidgetGallery scheme="light" /> };
export const WidgetStateContinuityDark = { tags: ['mockup'], render: () => <WidgetGallery scheme="dark" /> };
