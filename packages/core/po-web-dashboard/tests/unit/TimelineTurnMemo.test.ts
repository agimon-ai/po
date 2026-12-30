// @vitest-environment jsdom
import { Store } from '@tanstack/store';
import { act, createElement } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';

import { Transcript, type TranscriptTurnRenderProps } from '../../src/web/features/session/Timeline';
import { initialSessionState, type TimelineEntry } from '../../src/web/lib/sessionModel';

vi.mock('../../src/web/features/session/MessageMarkdown', () => ({
  MessageMarkdown: ({ text }: { text: string }) => createElement('span', null, text),
}));
const reply = (id: string, turnId: string, text: string): TimelineEntry => ({
  kind: 'assistant',
  id,
  turnId,
  text,
  thinking: '',
  streaming: false,
});

it('renders only the turn whose entries changed', async () => {
  vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
  // jsdom has no layout; the virtualizer reads the scroller's client size and renders no rows at zero.
  vi.spyOn(HTMLElement.prototype, 'clientHeight', 'get').mockReturnValue(800);
  vi.spyOn(HTMLElement.prototype, 'clientWidth', 'get').mockReturnValue(800);
  const first = reply('reply-1', 'run-1', 'First');
  const store = new Store({
    ...initialSessionState,
    entries: [
      first,
      { kind: 'settled', id: 'settled:run-1', tools: 0, entryIds: ['reply-1'] },
      { kind: 'user', id: 'prompt-2', text: 'Next' },
      reply('reply-2', 'run-2', 'Second'),
    ] as TimelineEntry[],
  });
  const renders: Record<string, number> = {};
  const Turn = ({ turn, renderEntry }: TranscriptTurnRenderProps) => {
    renders[turn.id] = (renders[turn.id] ?? 0) + 1;
    return createElement(
      'section',
      null,
      turn.sequence.map((entry) => renderEntry(entry)),
    );
  };
  const container = document.createElement('div');
  const root = createRoot(container);
  try {
    await act(async () =>
      root.render(createElement(Transcript, { store, sessionId: 'memo-session', empty: null, renderTurn: Turn })),
    );
    expect(renders).toEqual({ 'turn:run-1': 1, 'turn:run-2': 1 });
    await act(async () =>
      store.setState((state) => ({
        ...state,
        entries: [...state.entries.slice(0, -1), reply('reply-2', 'run-2', 'Second, streamed further')],
      })),
    );
    expect(container.textContent).toContain('Second, streamed further');
    expect(renders).toEqual({ 'turn:run-1': 1, 'turn:run-2': 2 });
  } finally {
    act(() => root.unmount());
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
  }
});
