// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ConversationAside } from '../../src/web/components/ConversationAside';

const mocks = vi.hoisted(() => ({ prompt: null as unknown, focus: vi.fn() }));
vi.mock('../../src/web/stores/useToolPrompt', () => ({ useToolPrompt: () => mocks.prompt }));
vi.mock('../../src/web/lib/promptFocus', () => ({ focusPrompt: mocks.focus }));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root | undefined;
let container: HTMLDivElement;

beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
    callback(0);
    return 0;
  });
  container = document.createElement('div');
  document.body.append(container);
});

afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  container.remove();
  mocks.prompt = null;
  mocks.focus.mockClear();
  vi.unstubAllGlobals();
});

async function render(props: { narrow?: boolean; conversationShown?: boolean; onOpenRail?: () => void }) {
  root = createRoot(container);
  await act(async () =>
    root?.render(
      createElement(ConversationAside, {
        narrow: props.narrow ?? false,
        conversationShown: props.conversationShown ?? false,
        onOpenRail: props.onOpenRail ?? (() => undefined),
        conversation: createElement('div', { 'data-testid': 'conversation-body' }),
        children: createElement('div', { 'data-testid': 'canvas' }),
      }),
    ),
  );
}

const cue = () => container.querySelector<HTMLButtonElement>('[data-testid="ask-po"]');
const sheet = () => container.querySelector<HTMLElement>('[data-testid="conversation-sheet"]');

describe('the conversation aside', () => {
  it('hides the cue while the host shows the conversation', async () => {
    await render({ conversationShown: true });
    expect(container.querySelector('[data-testid="canvas"]')).not.toBeNull();
    expect(cue()).toBeNull();
  });

  it('turns the cue rose while a tool prompt is pending', async () => {
    await render({});
    expect(cue()?.textContent).toBe('Ask Po');
    expect(cue()?.getAttribute('aria-label')).toBeNull();
    act(() => root?.unmount());

    mocks.prompt = { prompt: {}, dialog: {} };
    await render({});
    expect(cue()?.textContent).toBe('Po is asking');
    expect(cue()?.getAttribute('aria-label')).toBe('Po is asking you something. Open the conversation');
  });

  it('asks the host for its rail when wide, then focuses the prompt', async () => {
    const onOpenRail = vi.fn();
    await render({ onOpenRail });
    await act(async () => cue()?.click());
    expect(onOpenRail).toHaveBeenCalledOnce();
    expect(mocks.focus).toHaveBeenCalledOnce();
    expect(sheet()).toBeNull();
  });

  it('opens a sheet when narrow, closes it on Escape and returns focus to the cue', async () => {
    const onOpenRail = vi.fn();
    await render({ narrow: true, onOpenRail });
    expect(container.querySelector('[data-testid="conversation-body"]')).toBeNull();

    await act(async () => cue()?.click());
    expect(onOpenRail).not.toHaveBeenCalled();
    expect(sheet()?.getAttribute('role')).toBe('dialog');
    expect(sheet()?.getAttribute('aria-modal')).toBe('false');
    expect(container.querySelector('[data-testid="conversation-body"]')).not.toBeNull();
    expect(cue()).toBeNull();

    await act(async () =>
      sheet()?.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })),
    );
    expect(sheet()).toBeNull();
    expect(container.querySelector('[data-testid="conversation-body"]')).toBeNull();
    expect(document.activeElement).toBe(cue());
  });

  it('closes the sheet from its close button', async () => {
    await render({ narrow: true });
    await act(async () => cue()?.click());
    await act(async () => container.querySelector<HTMLButtonElement>('[aria-label="Close conversation"]')?.click());
    expect(sheet()).toBeNull();
    expect(document.activeElement).toBe(cue());
  });
});
