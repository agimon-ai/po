import { defineWebPlugin, formatCollisionAwareShortIds, type ChildConversationSpec } from '@agimon-ai/po-core/web';
import { Button } from '@agimon-ai/po-web-components';
import { useContext, useEffect } from 'react';

import { STORY_SESSION_ID, StoryFrame, storyTheme } from '../../components/Story.fixture';
import { DashboardRendererProvider, type DashboardRenderers } from '../../lib/dashboardRenderers';
import { bindDashboardTranscriptWatcher } from '../../lib/dashboardTranscript';
import { installWebPlugins } from '../../lib/pluginRegistry';
import { accountStore } from '../../stores/accountStore';
import { sessionsStore } from '../../stores/sessionsStore';
import { sessionStoreFor, setSessionStreamed } from '../../stores/sessionStore';
import { threadStoreKey } from '../../stores/threadStore';
import { usePluginSlotProps } from '../../stores/usePluginSlotProps';
import { ChildTranscriptSurfaceContext } from './ChildTranscriptSurface';
import { responseActivityStoreFor } from './quiet/ResponseActivitySheet';
import { seedConversationStory, storyEntries, storyTool } from './session.fixture';

const runs = ['run-8f21', 'run-8f22'] as const;
const labels = formatCollisionAwareShortIds(runs);
type Scenario = 'working' | 'viewer' | 'workflow' | 'dynamic' | 'detail';
const sharedQuestion = {
  ...storyTool,
  id: 'question',
  toolCallId: 'question',
  name: 'ask_user_question',
  output: 'Which viewport should I check?',
  result: { content: [{ type: 'text', text: 'Which viewport should I check?' }], details: { id: 'shared-question' } },
};
// The main session offers an Author action; transcript inspection must never receive it.
const authorSlot = { slot: 'author.open-source', parse: (data: unknown) => data };
function seedProviders() {
  installWebPlugins([
    defineWebPlugin({
      id: 'author',
      slots: [authorSlot],
      fills: [
        {
          id: 'open',
          slot: authorSlot.slot,
          data: { version: 1, createTab: () => ({ id: 'review', label: 'Review', panel: () => null }) },
        },
      ],
    }),
    defineWebPlugin({
      id: 'review',
      toolRenderers: [
        {
          tools: [storyTool.name],
          message: (props) =>
            props.toolInteraction === 'inspect' && !props.slotData(authorSlot).length ? (
              <p>{props.output}</p>
            ) : (
              <Button onClick={() => props.openTab('review')}>Edit source</Button>
            ),
          outputs: (props) =>
            props.toolInteraction === 'inspect'
              ? [{ id: 'review', title: 'Component report', content: <p>{props.output}</p> }]
              : [],
        },
      ],
    }),
  ]);
}
function ShowActivity() {
  const surfaceId = useContext(ChildTranscriptSurfaceContext)?.surfaceId;
  useEffect(() => {
    if (surfaceId)
      responseActivityStoreFor(surfaceId).setState(() => ({
        sessionId: STORY_SESSION_ID,
        kind: 'run',
        entryId: storyTool.id,
      }));
  }, [surfaceId]);
  return null;
}
function StoryPanel({ spec }: { spec: ChildConversationSpec }) {
  const props = usePluginSlotProps(STORY_SESSION_ID);
  return props.renderChildConversation?.(spec);
}
/** Exercise the real slot and template closure. No network, timers or live transport. */
export function childConversationStory(
  renderers: DashboardRenderers,
  scenario: Scenario = 'working',
  options: {
    width?: number;
    dual?: boolean;
    dark?: boolean;
    frame?: (children: React.ReactNode, index: number) => React.ReactNode;
  } = {},
) {
  const { width, dual, dark, frame } = options;
  const session = scenario === 'workflow' || scenario === 'dynamic';
  const readOnly = scenario === 'viewer' || scenario === 'dynamic';
  const detail = scenario === 'detail';
  seedConversationStory({ streaming: true, entries: [...storyEntries, sharedQuestion] });
  seedProviders();
  accountStore.setState((state) => ({ ...state, checked: true }));
  if (scenario === 'viewer')
    sessionsStore.setState((state) => ({
      ...state,
      byId: { ...state.byId, [STORY_SESSION_ID]: { ...state.byId[STORY_SESSION_ID]!, canInteract: false } },
    }));
  if (session) bindDashboardTranscriptWatcher(() => () => undefined);
  const windows = runs.slice(0, dual ? 2 : 1).map((id, index) => {
    const shortId = labels.get(id)!;
    const key = session ? id : threadStoreKey(STORY_SESSION_ID, id);
    if (session)
      sessionsStore.setState((state) => {
        const owner = state.byId[STORY_SESSION_ID]!;
        return {
          ...state,
          byId: { ...state.byId, [id]: { ...owner, canInteract: false, summary: { ...owner.summary, id } } },
        };
      });
    const working = !readOnly && !detail;
    sessionStoreFor(key).setState(() => ({
      ...sessionStoreFor(STORY_SESSION_ID).state,
      streaming: working,
      settled: !working,
      entries: [
        ...storyEntries.slice(0, 3),
        {
          ...storyTool,
          id: 'failed',
          toolCallId: 'failed',
          name: 'read',
          isError: true,
          output: 'Preview unavailable',
          result: { content: [{ type: 'text', text: 'Preview unavailable' }], details: undefined },
        },
        sharedQuestion,
        ...storyEntries.slice(3, 4),
        { kind: 'settled', id: 'review-settled', tools: 3 },
        ...(working
          ? [
              { kind: 'user' as const, id: 'guide', text: 'Check keyboard navigation too.' },
              {
                kind: 'assistant' as const,
                id: 'thinking',
                text: '',
                thinking: 'Reviewing focus order.',
                streaming: true,
              },
            ]
          : []),
      ],
    }));
    setSessionStreamed(key, true);
    const spec: ChildConversationSpec = {
      source: session ? { kind: 'session', sessionId: id } : { kind: 'thread', threadId: id },
      identity: {
        name: 'Review component stories',
        shortId,
        role: session ? 'Workflow step' : 'Assistant',
        detail: 'Component reviewer',
      },
      status: working ? { tone: 'running', label: 'Running' } : { tone: 'ok', label: 'Finished' },
      ...(readOnly || detail
        ? { readOnly: { reason: 'Read-only' } }
        : {
            steer: {
              draftTarget: { kind: session ? 'yaml-step' : 'team-run', hostId: 'local', key: id },
              placeholder: 'Guide review ' + shortId,
              send: async () => ({ status: 'delivered' }),
            },
          }),
      footer: detail ? <ShowActivity /> : undefined,
    };
    const panel = <StoryPanel spec={spec} />;
    return (
      <div
        key={id}
        style={{ width: width ?? '100%' }}
        className="flex h-full max-w-full shrink-0 flex-col overflow-hidden bg-po-bg [--po-avatar-indent:3.5rem] [--po-col-width:clamp(896px,75%,1152px)]"
      >
        {frame ? frame(panel, index) : panel}
      </div>
    );
  });
  return (
    <div
      style={storyTheme(dark ? 'dark' : 'light')}
      key={JSON.stringify([scenario, width, dual, dark])}
      className="h-screen w-screen bg-po-deep text-po-hi"
    >
      <StoryFrame path={'/session/' + STORY_SESSION_ID} className="flex h-full min-w-0 gap-2 overflow-auto">
        <DashboardRendererProvider value={renderers}>{windows}</DashboardRendererProvider>
      </StoryFrame>
    </div>
  );
}
