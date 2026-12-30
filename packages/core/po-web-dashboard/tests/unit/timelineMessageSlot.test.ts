// @vitest-environment jsdom
import { defineWebPlugin } from '@agimon-ai/po-core/web';
import { Store } from '@tanstack/store';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Transcript } from '../../src/web/features/session/Timeline';
import { installWebPlugins, resetWebPlugins } from '../../src/web/lib/pluginRegistry';
import { initialSessionState, type TimelineEntry } from '../../src/web/lib/sessionModel';
import { applySessionInteractions, applySessionsSnapshot, resetSessions } from '../../src/web/stores/sessionsStore';

vi.mock('../../src/web/features/session/MessageMarkdown', () => ({
  MessageMarkdown: ({ text }: { text: string }) => createElement('span', null, text),
}));
vi.mock('../../src/web/features/session/MentionPreviews', () => ({ MentionPreviews: () => null }));
vi.mock('@tanstack/react-virtual', () => ({
  useVirtualizer: ({ count, getItemKey }: { count: number; getItemKey: (index: number) => string }) => ({
    getVirtualItems: () =>
      Array.from({ length: count }, (_, index) => ({
        index,
        key: getItemKey(index),
        start: index * 80,
        end: index * 80 + 80,
      })),
    getTotalSize: () => count * 80,
    getOffsetForIndex: (index: number) => [index * 80],
    measureElement: () => undefined,
    takeSnapshot: () => [],
    measure: () => undefined,
  }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const icon = () => createElement('svg');
const action = (id: string, withIcon = true) => ({
  id,
  label: `Action ${id}`,
  ...(withIcon ? { icon } : {}),
  run: () => undefined,
});

let root: Root | undefined;
beforeEach(() => {
  applySessionsSnapshot({
    sessions: [
      {
        id: 'session-1',
        name: 'Conversation',
        cwd: '/workspace',
        createdAt: '2026-01-01T00:00:00.000Z',
        updatedAt: '2026-01-01T00:00:00.000Z',
        attach: 'attached',
      },
    ],
  });
  applySessionInteractions({ 'session-1': true });
});
afterEach(() => {
  act(() => root?.unmount());
  root = undefined;
  resetWebPlugins();
  resetSessions();
});

const markup = (entries: TimelineEntry[], dense = false) =>
  renderToStaticMarkup(
    createElement(Transcript, {
      store: new Store({ ...initialSessionState, entries }),
      sessionId: 'session-1',
      empty: null,
      dense,
    }),
  );

describe('the fixed message action slot', () => {
  it('asks before rewinding and offers Copy beside Quote', async () => {
    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root?.render(
        createElement(Transcript, {
          store: new Store({
            ...initialSessionState,
            entries: [{ kind: 'user', id: 'u', text: 'go back here' }] as TimelineEntry[],
          }),
          sessionId: 'session-1',
          empty: null,
        }),
      ),
    );
    expect(container.querySelector('[data-testid="entry-copy"]')).not.toBeNull();
    expect(document.querySelector('[data-testid="entry-rewind-confirm"]')).toBeNull();
    await act(async () => container.querySelector<HTMLElement>('[data-testid="entry-rewind"]')!.click());
    const confirm = document.querySelector<HTMLElement>('[data-testid="entry-rewind-confirm"]');
    expect(confirm?.textContent).toContain('Rewind to here?');
    // Without a live session protocol the confirmation says why and keeps Rewind disabled.
    expect(confirm?.textContent).toContain('Rewind needs a live connection.');
    expect(document.querySelector<HTMLButtonElement>('[data-testid="entry-rewind-confirm-action"]')?.disabled).toBe(
      true,
    );
    container.remove();
  });

  it('reserves the same 112px slot while streaming and settled, hiding only the time and actions', () => {
    const streaming = markup([
      { kind: 'assistant', id: 'a', text: 'hello there', thinking: '', streaming: true, timestamp: 1 },
    ]);
    const settled = markup([
      { kind: 'assistant', id: 'a', text: 'hello there', thinking: '', streaming: false, timestamp: 1 },
    ]);
    for (const html of [streaming, settled]) {
      expect(html).toMatch(/data-testid="entry-slot" class="[^"]*w-\[112px\] shrink-0/);
    }
    expect(streaming).not.toContain('data-testid="entry-time"');
    expect(streaming).not.toContain('data-testid="entry-actions"');
    expect(settled).toContain('data-testid="entry-time"');
    expect(settled).toContain('data-testid="entry-actions"');
    // The text column is identical either side of settling, so lines break the same.
    const column = (html: string) =>
      html.slice(html.indexOf('data-testid="entry-text"'), html.indexOf('data-testid="entry-slot"'));
    expect(column(settled)).toBe(column(streaming).replace(/<span[^>]*stream[^>]*><\/span>/i, ''));
  });

  it('keeps the slot without a timestamp and swaps by opacity with no hover outline', () => {
    const html = markup([{ kind: 'user', id: 'u', text: 'hi' }]);
    expect(html).toContain('data-testid="entry-slot"');
    expect(html).not.toContain('data-testid="entry-time"');
    const actions = /data-testid="entry-actions" class="([^"]*)"/.exec(html)?.[1] ?? '';
    expect(actions).toContain('absolute');
    for (const token of ['transition-opacity', 'duration-140', 'motion-reduce:transition-none'])
      expect(actions).toContain(token);
    expect(actions).not.toMatch(/\b(border|ring|shadow)\b/);
    expect(html).not.toMatch(/group-hover\/message:(border|ring)/);
  });

  it('shows one icon plugin action inline and moves 4+ or label-only actions to the overflow menu', () => {
    const user: TimelineEntry[] = [{ kind: 'user', id: 'u', text: 'capture me' }];
    installWebPlugins([defineWebPlugin({ id: 'one', userMessageActions: [action('a')] })]);
    const single = markup(user);
    expect(single.match(/data-testid="entry-plugin-action"/g)).toHaveLength(1);
    expect(single).not.toContain('data-testid="entry-overflow"');

    resetWebPlugins();
    installWebPlugins([
      defineWebPlugin({ id: 'many', userMessageActions: [action('a'), action('b'), action('c'), action('d')] }),
    ]);
    const many = markup(user);
    expect(many).not.toContain('data-testid="entry-plugin-action"');
    expect(many.match(/data-testid="entry-overflow"/g)).toHaveLength(1);
    expect(many.match(/data-testid="entry-(rewind|quote|overflow)"/g)).toHaveLength(3);

    resetWebPlugins();
    installWebPlugins([defineWebPlugin({ id: 'label', userMessageActions: [action('a', false)] })]);
    const labelOnly = markup(user);
    expect(labelOnly).not.toContain('data-testid="entry-plugin-action"');
    expect(labelOnly).toContain('data-testid="entry-overflow"');
  });

  it('keeps the dense user toolbar out of the text column', async () => {
    const container = document.createElement('div');
    root = createRoot(container);
    await act(async () =>
      root?.render(
        createElement(Transcript, {
          store: new Store({
            ...initialSessionState,
            entries: [{ kind: 'user', id: 'u', text: 'Full width message' }] as TimelineEntry[],
          }),
          sessionId: 'session-1',
          empty: null,
          dense: true,
        }),
      ),
    );
    const row = container.querySelector('[data-testid="entry-user"]')!;
    expect(row.querySelector('[data-testid="entry-slot"]')?.parentElement?.classList.contains('absolute')).toBe(true);
    expect(row.textContent).toContain('Full width message');
  });

  it('heads a stacked reply with the slot beside the avatar', async () => {
    const container = document.createElement('div');
    root = createRoot(container);
    await act(async () =>
      root?.render(
        createElement(Transcript, {
          store: new Store({
            ...initialSessionState,
            entries: [
              { kind: 'assistant', id: 'a', text: 'answer', thinking: '', streaming: false, timestamp: 1 },
            ] as TimelineEntry[],
          }),
          sessionId: 'session-1',
          empty: null,
          dense: true,
        }),
      ),
    );
    const row = container.querySelector('[data-testid="entry-assistant"]')!;
    const slot = row.querySelector('[data-testid="entry-slot"]')!;
    expect(slot.parentElement).toBe(row.firstElementChild);
    expect(slot.parentElement?.querySelector('[aria-label]')).not.toBeNull();
  });

  it('opens a touch menu with every action in rows at least 44px tall', async () => {
    installWebPlugins([defineWebPlugin({ id: 'many', userMessageActions: [action('a'), action('b', false)] })]);
    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () =>
      root?.render(
        createElement(Transcript, {
          store: new Store({
            ...initialSessionState,
            entries: [{ kind: 'user', id: 'u', text: 'capture me' }] as TimelineEntry[],
          }),
          sessionId: 'session-1',
          empty: null,
        }),
      ),
    );
    const trigger = container.querySelector<HTMLElement>('[data-testid="entry-touch-actions"]')!;
    expect(trigger.className).toContain('[@media(hover:none)]:inline-flex');
    // Visually 24px inside the 28px slot, with a 44px tap area drawn by its ::after.
    expect(trigger.className).toContain('size-6');
    expect(trigger.className).toContain('after:-inset-2.5');
    await act(async () => {
      trigger.focus();
      trigger.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    });
    const items = [...document.querySelectorAll<HTMLElement>('[role="menuitem"]')];
    expect(items.map((item) => item.textContent)).toEqual([
      'Rewind to message',
      'Quote message',
      'Copy message',
      'Action a',
      'Action b',
    ]);
    for (const item of items) expect(item.className).toMatch(/min-h-11/);
    container.remove();
  });
});
