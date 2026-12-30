import type { SessionRef, SessionMessageArgs } from '@agimon-ai/po-core/sessionProtocol';
import { Button } from '@agimon-ai/po-web-components';
import {
  bindSessionProtocol,
  DashboardRendererProvider,
  type DashboardRenderers,
  sessionStoreFor,
  uiStore,
} from '@agimon-ai/po-web-dashboard';
import { seedConversationStory, STORY_SESSION_ID } from '@agimon-ai/po-web-dashboard/testing';
import {
  Composer,
  DockConversation,
  SessionActivity,
  SessionTranscriptView,
  ThreadView,
} from '@agimon-ai/po-web-dashboard/views';
import { useEffect, useRef, useState } from 'react';

import { FocusedDeskPanel } from '../_components/FocusedDeskPanel';
import { StudioAnchor } from '../_scene/StudioAnchor';
import { DeskStoryFrame, watchFixtureTranscript } from './deskStory.fixture';

const meta = { title: 'Studio/FocusedDeskPanel', tags: ['style-system', 'mockup'] };
export default meta;

const renderers: DashboardRenderers = {
  activity: (sessionId, onOpenConversation) => (
    <SessionActivity sessionId={sessionId} onOpenConversation={onOpenConversation} />
  ),
  thread: (sessionId, threadId, options) => <ThreadView sessionId={sessionId} threadId={threadId} options={options} />,
  transcript: (sessionId, options) => (
    <SessionTranscriptView sessionId={sessionId} options={options} watch={watchFixtureTranscript} />
  ),
};

const run = { id: 'proofread', kind: 'run', status: 'open' } as const;
// Only the focused Composer gets a local command responder. No delivery or host.
function bindFocusedFixture() {
  const store = sessionStoreFor(STORY_SESSION_ID);
  const abort = () =>
    store.setState((state) => ({
      ...state,
      streaming: false,
      lifecycle: { revision: 2, operation: null, paused: false, queue: state.lifecycle?.queue ?? [] },
      entries: state.entries.map((entry) => (entry.kind === 'assistant' ? { ...entry, streaming: false } : entry)),
    }));
  function append({ text }: SessionMessageArgs) {
    store.setState((state) => ({
      ...state,
      entries: [...state.entries, { kind: 'user', id: 'draft-' + state.entries.length, text }],
    }));
  }
  const service = {
    abort,
    abortOperation: abort,
    prompt: append,
    steer: append,
    enqueueAutomatic: ({ text }: SessionMessageArgs) =>
      store.setState((state) => {
        if (!state.lifecycle) return state;
        const item = {
          id: 'queue-' + state.entries.length,
          text,
          delivery: 'followUp',
          scheduling: 'automatic',
          disposition: 'pending',
        } as const;
        return {
          ...state,
          lifecycle: { ...state.lifecycle, queue: [...state.lifecycle.queue, item] },
          entries: [...state.entries, { ...item, kind: 'queued' }],
        };
      }),
  };
  return bindSessionProtocol(STORY_SESSION_ID, service as unknown as SessionRef, () => {});
}

function Panel({ quiet, docked, tools }: { quiet: boolean; docked: boolean; tools: boolean }) {
  const [open, setOpen] = useState(true);
  const [lost, setLost] = useState(docked);
  const trigger = useRef<HTMLButtonElement>(null);
  useEffect(bindFocusedFixture, []);
  useEffect(() => {
    const previous = uiStore.state;
    uiStore.setState((state) => ({ ...state, dockChosen: true, dockOpen: tools }));
    return () => {
      uiStore.setState(() => previous);
    };
  }, [tools]);
  useEffect(() => {
    if (!open) trigger.current?.focus();
  }, [open]);
  const width = window.innerWidth;
  const height = window.innerHeight;
  return (
    <main className="relative flex h-dvh flex-col items-start p-3">
      <div className="flex items-center gap-2">
        <Button ref={trigger} variant="outline" aria-expanded={open} onClick={() => setOpen(!open)}>
          Po’s desk
        </Button>
        {docked && (
          <Button variant="outline" onClick={() => setLost(!lost)}>
            {lost ? 'Restore graphics' : 'Lose graphics'}
          </Button>
        )}
      </div>
      {open &&
        (quiet ? (
          <div className="flex min-h-0 w-full flex-1 flex-col">
            <DockConversation label="field-guide.md" composer={<Composer quiet />} />
          </div>
        ) : (
          <StudioAnchor.Provider
            value={
              lost
                ? null
                : {
                    x: width * (width < 768 ? 0.5 : 0.65),
                    y: height * (width < 768 ? 0.3 : 0.5),
                    size: Math.min(430, width / 2),
                    width,
                    height,
                  }
            }
          >
            <FocusedDeskPanel
              id={STORY_SESSION_ID}
              name="Po"
              subtitle="Build · Outback"
              onBack={() => setOpen(false)}
            />
          </StudioAnchor.Provider>
        ))}
    </main>
  );
}

function preview(streaming: boolean, quiet = false, dark = false, docked = false, tools = false) {
  seedConversationStory(
    {
      streaming,
      profileIdentity: { profile: 'po', name: 'Po' },
      lifecycle: { revision: 1, operation: streaming ? run : null, paused: false, queue: [] },
      entries: [
        {
          kind: 'user',
          id: 'request',
          text: 'Check the field guide before I send it to the team. What still needs work?',
        },
        {
          kind: 'assistant',
          id: 'review',
          text:
            'The walking route and the map agree. **Two captions** still refer to the old trail markers. I ' +
            (streaming
              ? 'am checking those against the new photographs.'
              : 'updated them to match the new photographs.'),
          thinking: '',
          streaming,
        },
      ],
    },
    { draft: streaming ? 'Keep the original place names.' : '' },
  );
  return (
    <DeskStoryFrame dark={dark}>
      <DashboardRendererProvider value={renderers}>
        <Panel quiet={quiet} docked={docked} tools={tools} />
      </DashboardRendererProvider>
    </DeskStoryFrame>
  );
}
export const Playground = { render: () => preview(true) };
export const StreamingWithComposerFocus = { render: () => preview(true) };
export const Idle = { render: () => preview(false) };
export const DockQuiet = { render: () => preview(true, true) };
export const PlaygroundDark = { render: () => preview(true, false, true) };
export const StreamingWithComposerFocusDark = { render: () => preview(true, false, true) };
export const IdleDark = { render: () => preview(false, false, true) };
export const DockQuietDark = { render: () => preview(true, true, true) };
export const GraphicsLostWithDraft = { render: () => preview(true, false, false, true) };
export const ToolsWithDraft = { render: () => preview(true, false, false, false, true) };
