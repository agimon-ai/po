/// <reference lib="dom" />
// @vitest-environment jsdom
import { qualifyHostId } from '@agimon-ai/po-web-dashboard/core';
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const loadMock = vi.hoisted(() => vi.fn());

vi.mock('../src/services/hostActions', () => ({
  loadSessionAvatar: loadMock,
}));

import { resetSessionAvatarsForTest, useSessionAvatars } from '../src/app/sessionAvatars';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);

let container: HTMLDivElement;
let root: ReturnType<typeof createRoot>;

function entry(id: string, name: string, iconVersion?: string) {
  return {
    summary: {
      id,
      name,
      profile: { name, ...(iconVersion === undefined ? {} : { iconVersion }) },
    },
  };
}

beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.clearAllMocks();
  resetSessionAvatarsForTest();
  container = document.createElement('div');
  root = createRoot(container);
});

afterEach(async () => {
  await act(async () => root.unmount());
  resetSessionAvatarsForTest();
});

it('isolates same profile name and iconVersion across different hosts', async () => {
  const hostA = '11111111-1111-4111-8111-111111111111';
  const hostB = '22222222-2222-4222-8222-222222222222';
  loadMock.mockImplementation(async (sessionId: string) =>
    sessionId.startsWith(hostA) ? 'data:image/png;base64,HOSTA' : 'data:image/png;base64,HOSTB',
  );

  let latest: Readonly<Record<string, string>> = {};
  function Harness({ order, byId }: { order: readonly string[]; byId: Record<string, unknown> }) {
    latest = useSessionAvatars(order, byId as never);
    return null;
  }

  const s1 = qualifyHostId(hostA, 's1');
  const s2 = qualifyHostId(hostB, 's2');
  await act(async () =>
    root.render(
      createElement(Harness, {
        order: [s1, s2],
        byId: {
          [s1]: entry(s1, 'ponytail', 'v1'),
          [s2]: entry(s2, 'ponytail', 'v1'),
        },
      }),
    ),
  );

  expect(loadMock).toHaveBeenCalledTimes(2);
  expect(latest[s1]).toBe('data:image/png;base64,HOSTA');
  expect(latest[s2]).toBe('data:image/png;base64,HOSTB');
});

it('aborts in-flight loads when the last consumer unmounts and keeps loads alive while another consumer remains', async () => {
  const signals: AbortSignal[] = [];
  loadMock.mockImplementation(
    (_id: string, _version: string, opts?: { signal?: AbortSignal }) =>
      new Promise<string>((_resolve, reject) => {
        if (opts?.signal) {
          signals.push(opts.signal);
          opts.signal.addEventListener('abort', () => reject(new DOMException('Aborted', 'AbortError')));
        }
      }),
  );

  function Consumer({ order, byId }: { order: readonly string[]; byId: Record<string, unknown> }) {
    useSessionAvatars(order, byId as never);
    return null;
  }

  const s1 = qualifyHostId('11111111-1111-4111-8111-111111111111', 's1');
  const byId = { [s1]: entry(s1, 'ponytail', 'v1') };

  await act(async () =>
    root.render(
      createElement(
        'div',
        null,
        createElement(Consumer, { key: 'c1', order: [s1], byId }),
        createElement(Consumer, { key: 'c2', order: [s1], byId }),
      ),
    ),
  );
  expect(signals).toHaveLength(1);
  expect(signals[0]?.aborted).toBe(false);

  // Unmount one consumer: second consumer still needs s1, so signal stays active.
  await act(async () =>
    root.render(createElement('div', null, createElement(Consumer, { key: 'c2', order: [s1], byId }))),
  );
  expect(signals[0]?.aborted).toBe(false);

  // Unmount last consumer: in-flight request is aborted.
  await act(async () => root.render(null));
  expect(signals[0]?.aborted).toBe(true);
});
