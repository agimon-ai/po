// @vitest-environment jsdom
import { act, createElement as h } from 'react';
import { createRoot } from 'react-dom/client';
import { afterAll, beforeAll, describe, expect, it } from 'vitest';

import { useFollowBottom } from '../../src/web/lib/useFollowBottom';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const ROW = 100;
const VIEW = 300;
const JUMP = '[data-testid="jump"]';
let resize: () => void = () => undefined;
const offsetTop = Object.getOwnPropertyDescriptor(HTMLElement.prototype, 'offsetTop');

beforeAll(() => {
  // jsdom has no layout: each row is ROW tall, stacked in document order.
  Object.defineProperty(HTMLElement.prototype, 'offsetTop', {
    configurable: true,
    get(this: HTMLElement) {
      return this.parentElement ? [...this.parentElement.children].indexOf(this) * ROW : 0;
    },
  });
  globalThis.ResizeObserver = class {
    constructor(callback: () => void) {
      resize = callback;
    }
    observe() {}
    unobserve() {}
    disconnect() {}
  } as unknown as typeof ResizeObserver;
});
afterAll(() => {
  if (offsetTop) Object.defineProperty(HTMLElement.prototype, 'offsetTop', offsetTop);
});

function List({ rows, resetKey }: { rows: readonly string[]; resetKey: string }) {
  const follow = useFollowBottom({ resetKey, headId: rows[0] ?? null, tailId: rows.at(-1) ?? null });
  return h(
    'div',
    null,
    h(
      'div',
      { ref: follow.bindContainer, tabIndex: -1, 'data-testid': 'body' },
      h(
        'div',
        { ref: follow.bindContent },
        rows.map((id) => h('button', { key: id, type: 'button', 'data-entry-id': id }, id)),
      ),
    ),
    follow.unread
      ? h('button', { type: 'button', 'data-testid': 'jump', onClick: follow.jumpToBottom }, 'New activity below')
      : null,
  );
}

async function setup(rows: readonly string[]) {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  let height = rows.length * ROW;
  const render = async (next: readonly string[], resetKey = 'a') => {
    height = next.length * ROW;
    await act(async () => root.render(h(List, { rows: next, resetKey })));
  };
  await render(rows);
  const body = host.querySelector<HTMLElement>('[data-testid="body"]')!;
  Object.defineProperty(body, 'scrollHeight', { get: () => height });
  Object.defineProperty(body, 'clientHeight', { get: () => VIEW });
  const scrollUser = async (top: number) => {
    body.scrollTop = top;
    await act(async () => body.dispatchEvent(new Event('scroll')));
  };
  return {
    host,
    body,
    render,
    scrollUser,
    grow: async (by: number) => {
      height += by;
      await act(async () => resize());
    },
    unmount: () => act(async () => root.unmount()),
  };
}

const rows = (count: number, from = 1) => Array.from({ length: count }, (_, index) => `r${String(index + from)}`);

describe('useFollowBottom', () => {
  it('snaps to the bottom on open and on a reset, and pins new tail rows while following', async () => {
    const view = await setup(rows(5));
    // Mounted before the scrollHeight stub, so re-key to snap against it.
    await view.render(rows(5), 'b');
    expect(view.body.scrollTop).toBe(500);
    await view.render(rows(6), 'b');
    expect(view.body.scrollTop).toBe(600);
    expect(view.host.querySelector(JUMP)).toBeNull();
    await view.scrollUser(0);
    await view.render(rows(6), 'c');
    expect(view.body.scrollTop).toBe(600);
    await view.unmount();
  });

  it('pauses on scroll up, upward wheel and interaction, and holds place on growth without the pill', async () => {
    const view = await setup(rows(6));
    await view.render(rows(6), 'b');
    await view.scrollUser(100);
    await view.grow(200);
    expect(view.body.scrollTop).toBe(100);
    expect(view.host.querySelector(JUMP)).toBeNull();

    await view.scrollUser(view.body.scrollHeight - VIEW);
    await act(async () => view.body.dispatchEvent(new WheelEvent('wheel', { deltaY: -10 })));
    await view.grow(100);
    expect(view.body.scrollTop).toBe(800 - VIEW);

    await view.scrollUser(900 - VIEW);
    await view.grow(0);
    expect(view.body.scrollTop).toBe(900);
    await act(async () =>
      view.body.querySelector('button')!.dispatchEvent(new Event('pointerdown', { bubbles: true })),
    );
    await view.grow(100);
    expect(view.body.scrollTop).toBe(900);
    await view.unmount();
  });

  it('keeps place on prepend, shows the pill for a new tail while paused, and the pill resumes', async () => {
    const view = await setup(rows(6, 3));
    await view.render(rows(6, 3), 'b');
    await view.scrollUser(200);
    await view.render(rows(8, 1), 'b');
    expect(view.body.scrollTop).toBe(400);
    expect(view.host.querySelector(JUMP)).toBeNull();

    await view.render(rows(9, 1), 'b');
    expect(view.body.scrollTop).toBe(400);
    const jump = view.host.querySelector<HTMLButtonElement>(JUMP)!;
    await act(async () => jump.click());
    expect(view.body.scrollTop).toBe(900);
    expect(view.host.querySelector(JUMP)).toBeNull();
    expect(document.activeElement).toBe(view.body);
    await view.unmount();
  });
});
