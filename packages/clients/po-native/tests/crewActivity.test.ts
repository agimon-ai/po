/// <reference lib="dom" />
// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { expect, it, vi } from 'vitest';

const timing = vi.hoisted(() => vi.fn());
vi.mock('react-native', () => ({
  Animated: {
    View: ({ children }: { children: ReactNode }) => children,
    Value: class {
      setValue = vi.fn();
    },
    timing,
  },
  AccessibilityInfo: { isReduceMotionEnabled: async () => true, addEventListener: () => ({ remove: vi.fn() }) },
  Image: () => null,
  Text: ({ children }: { children: ReactNode }) => children,
  View: ({ children }: { children: ReactNode }) => children,
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () => ({ CheckIcon: () => null }));
vi.mock('@agimon-ai/po-native-components/surfaceActivity', () => ({ useSurfaceActivity: () => true }));
vi.mock('@agimon-ai/po-core/native', () => ({
  useT: () => (_: string, text: string, vars?: { name: string }) => text.replace('{name}', vars?.name ?? ''),
}));
vi.mock('@agimon-ai/po-web-dashboard/core', () => ({ sessionStoreFor: () => session }));
vi.mock('@tanstack/react-store', () => ({
  useStore: (store: unknown, select: (state: unknown) => unknown) => select(store),
}));
import { CrewActivity } from '../../../core/po-native-dashboard/src/components/ActivityPanel';

const session = {
  lifecycle: {
    operation: { kind: 'run', id: 'one', status: 'open' } as null | { kind: string; id: string; status: string },
  },
  activeTools: [],
  entries: [] as unknown[],
};

it('waits 400ms, holds stopping until acknowledgement, and checks only completed answers', async () => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const client = 'react-dom/client';
  const { createRoot } = await import(client);
  const node = document.createElement('div');
  const root = createRoot(node);
  const render = () =>
    act(async () =>
      root.render(createElement(CrewActivity, { sessionId: 'one', crew: { name: 'Moth', icon: 'custom' } })),
    );
  const advance = (ms: number) =>
    act(async () => {
      vi.advanceTimersByTime(ms);
    });
  vi.useFakeTimers();
  try {
    await render();
    await advance(399);
    expect(node.textContent).toBe('');
    await advance(1);
    expect(node.textContent).toBe('Moth is working');
    session.lifecycle.operation!.status = 'aborting';
    await render();
    await advance(5000);
    expect(node.textContent).toBe('Stopping…');
    session.lifecycle.operation = null;
    await render();
    expect(node.textContent).toBe('');
    session.lifecycle.operation = { kind: 'run', id: 'two', status: 'open' };
    await render();
    session.lifecycle.operation = null;
    session.entries = [{ kind: 'assistant', id: 'a', text: 'Done', streaming: false }];
    await render();
    expect(node.textContent).toBe('Ready');
    await advance(2000);
    expect(node.textContent).toBe('');
    session.entries = [{ kind: 'notice', tone: 'error' }];
    await render();
    expect(node.textContent).toContain('try again');
    expect(timing).not.toHaveBeenCalled();
  } finally {
    await act(async () => root.unmount());
    vi.useRealTimers();
  }
});
