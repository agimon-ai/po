// @vitest-environment jsdom
import { defineWebPlugin, type MessageContextCardRenderProps } from '@agimon-ai/po-core/web';
import { Store } from '@tanstack/store';
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { renderToStaticMarkup } from 'react-dom/server';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { Transcript } from '../../src/web/features/session/Timeline';
import { HOST_SLOTS, installWebPlugins, resetWebPlugins } from '../../src/web/lib/pluginRegistry';
import { initialSessionState, type SessionState, type TimelineEntry } from '../../src/web/lib/sessionModel';
import { applySessionInteractions, applySessionsSnapshot, resetSessions } from '../../src/web/stores/sessionsStore';

vi.mock('../../src/web/features/session/MessageMarkdown', () => ({
  MessageMarkdown: ({ text }: { text: string }) => createElement('span', null, text),
}));
vi.mock('@tanstack/react-router', async (original) => ({
  ...(await original<typeof import('@tanstack/react-router')>()),
  Link: ({ to, params, children, ...rest }: { to: string; params?: Record<string, string>; children?: unknown }) =>
    createElement(
      'a',
      { ...rest, href: to.replace(/\$(\w+)/gu, (_, key: string) => params?.[key] ?? '') },
      children as never,
    ),
}));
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

const minute = 60_000;
const pasted = 'look at this\n\nAttached file "notes.txt":\n\nline one\nline two';
const user = (id: string, at: number, text = id): TimelineEntry => ({ kind: 'user', id, text, timestamp: at });
const reply = (id: string, at: number): TimelineEntry => ({
  kind: 'assistant',
  id,
  text: id,
  thinking: '',
  streaming: false,
  timestamp: at,
});

const render = (entries: TimelineEntry[]) =>
  renderToStaticMarkup(
    createElement(Transcript, {
      store: new Store({ ...initialSessionState, entries }),
      sessionId: 'session-1',
      empty: null,
    }),
  );

const headerOf = (container: HTMLElement, anchor: string) =>
  container.querySelector<HTMLElement>(`[data-anchor-key="${anchor}"][data-sender-header]`)?.dataset.senderHeader;

describe('sender runs', () => {
  it('heads only the first message of a run, says You in a 1-on-1 and names the assistant without a role pill', () => {
    const html = render([user('u1', 0), user('u2', minute), reply('a1', 2 * minute), reply('a2', 3 * minute)]);
    expect(html.match(/data-sender-header="true"/g)).toHaveLength(2);
    expect(html.match(/data-sender-header="false"/g)).toHaveLength(2);
    expect(html).toMatch(/data-testid="entry-user-sender"[^>]*>You</);
    expect(html).toMatch(/data-testid="entry-assistant-sender"[^>]*>Po</);
    expect(html).not.toContain('>Assistant<');
    // A continuation keeps the avatar column so the run starts on one edge.
    expect(html.match(/data-testid="entry-avatar-space"/g)).toHaveLength(2);
  });

  it('starts a new run after five quiet minutes', () => {
    const html = render([user('u1', 0), user('u2', 6 * minute)]);
    expect(html.match(/data-sender-header="true"/g)).toHaveLength(2);
  });
});

describe('intercom senders', () => {
  const peer = (id: string, at: number, extra: Partial<TimelineEntry> = {}): TimelineEntry =>
    ({
      kind: 'intercom',
      id,
      intent: 'send',
      name: 'Rhea',
      seed: 'rhea',
      role: '',
      senderRole: 'session',
      sessionId: 'session-1',
      text: id,
      timestamp: at,
      ...extra,
    }) as TimelineEntry;

  it('heads a peer run once with a Peer pill, links a reachable peer, and names a recipient only when recorded', () => {
    const html = render([peer('p1', 0, { recipientName: 'Ops' } as Partial<TimelineEntry>), peer('p2', minute)]);
    expect(html.match(/data-testid="entry-intercom"[^>]*data-sender-header="true"/g)).toHaveLength(1);
    expect(html.match(/data-testid="entry-intercom-role"[^>]*>Peer</g)).toHaveLength(1);
    expect(html).toContain('data-testid="entry-intercom-peer-link"');
    expect(html).toContain('href="/session/session-1"');
    expect(html).toContain('focus-visible:ring-po-green/70');
    expect(html.match(/data-testid="entry-intercom-recipient"[^>]*>-&gt; Ops</g)).toHaveLength(1);
  });

  it('keeps an unknown peer as plain text and gives crew their role, never a pill for no role', () => {
    const unknown = render([peer('p1', 0, { sessionId: 'elsewhere' } as Partial<TimelineEntry>)]);
    expect(unknown).not.toContain('entry-intercom-peer-link');
    const crew = render([
      peer('c1', 0, { senderRole: undefined, sessionId: undefined, role: 'reviewer' } as Partial<TimelineEntry>),
      peer('c2', 6 * minute, {
        senderRole: undefined,
        sessionId: undefined,
        seed: 'other',
        name: 'Bo',
      } as Partial<TimelineEntry>),
    ]);
    expect(crew.match(/data-testid="entry-intercom-role"[^>]*>reviewer</g)).toHaveLength(1);
    expect(crew.match(/data-testid="entry-intercom-role"/g)).toHaveLength(1);
  });
});

describe('top-of-message card stack', () => {
  it('lifts pasted text out of the prose into a fixed-height stack above it', () => {
    const html = render([user('u1', 0, pasted)]);
    expect(html).toContain('data-slot="attachment-card-stack"');
    expect(html).toContain('h-[196px]');
    expect(html).toContain('data-kind="pasted-text"');
    // The prose is only what the person wrote; the pasted body lives in the card.
    expect(html).toContain('<span>look at this</span>');
    expect(html).not.toContain('line two');
    expect(html.indexOf('attachment-card-stack')).toBeLessThan(html.indexOf('look at this'));
  });

  it('draws a claimed context item with the message-context-card contribution, else a generic card', () => {
    const context = 'review\n\nReferenced context "Canvas":\n\nAuthor document: plan.md';
    expect(render([user('u1', 0, context)])).toContain('Context: Canvas');
    installWebPlugins([
      defineWebPlugin({
        id: 'probe',
        fills: [
          {
            slot: HOST_SLOTS.messageContextCard,
            id: 'probe',
            data: {
              claims: (input: { body: string }) => input.body.includes('Author document:'),
              component: ({ context: item }: MessageContextCardRenderProps) =>
                createElement('output', { 'data-testid': 'probe-card' }, item.label),
            },
          },
        ],
      }),
    ]);
    const claimed = render([user('u1', 0, context)]);
    expect(claimed).toContain('data-testid="probe-card"');
    expect(claimed).not.toContain('Context: Canvas');
  });
});

describe('prepending an older page', () => {
  it('keeps the anchored boundary row headed and its stack in place when the run it belongs to arrives above', async () => {
    // Page B opens mid-run: its first row continues a run that started on page A.
    const pageA = [reply('a0', 0), user('u1', minute)];
    const pageB = [user('u2', 2 * minute, pasted), user('u3', 3 * minute), reply('a4', 4 * minute)];
    const store = new Store<SessionState>({ ...initialSessionState, entries: pageB });
    const container = document.createElement('div');
    document.body.append(container);
    root = createRoot(container);
    await act(async () => root?.render(createElement(Transcript, { store, sessionId: 'session-1', empty: null })));
    const before = container.querySelector('[data-anchor-key="u2"]')?.outerHTML;
    expect(headerOf(container, 'u2')).toBe('true');
    expect(headerOf(container, 'u3')).toBe('false');

    await act(async () => store.setState((state) => ({ ...state, entries: [...pageA, ...pageB] })));

    // The boundary row renders exactly as before: same header, same fixed-height stack, so nothing above it shifts.
    expect(container.querySelector('[data-anchor-key="u2"]')?.outerHTML).toBe(before);
    expect(headerOf(container, 'u1')).toBe('true');
    expect(headerOf(container, 'u2')).toBe('true');
    expect(headerOf(container, 'u3')).toBe('false');
    // No row is duplicated or dropped across the prepend.
    const rows = [...container.querySelectorAll<HTMLElement>('[data-sender-header]')].map(
      (row) => row.dataset.anchorKey,
    );
    expect(rows).toEqual(['a0', 'u1', 'u2', 'u3', 'a4']);
    expect(container.querySelectorAll('[data-slot="attachment-card-stack"]')).toHaveLength(1);
    container.remove();
  });

  it('collapses the same split run when it is loaded in one piece', () => {
    const html = render([reply('a0', 0), user('u1', minute), user('u2', 2 * minute, pasted)]);
    expect(html).toMatch(/data-anchor-key="u2" data-sender-header="false"/);
  });
});
