// @vitest-environment jsdom
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, createElement, type ReactNode } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const calls = vi.hoisted(() => ({
  phase: vi.fn(),
  textRenders: vi.fn(),
}));
vi.mock('react-native', () => {
  const Host = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    Text: Host,
    View: Host,
    Pressable: ({ children, onPress }: { children?: ReactNode; onPress?: () => void }) =>
      createElement('button', { onClick: onPress }, children),
    ScrollView: Host,
  };
});
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', async () => {
  const { useEffect, useRef } = await import('react');
  const Host = ({ children }: { children?: ReactNode }) => createElement('div', null, children);
  return {
    fontOf: () => '',
    Button: Host,
    InfoStrip: Host,
    Dot: Host,
    EmptyState: Host,
    WorkflowIcon: Host,
    StatusBadge: (props: { children?: ReactNode }) => {
      calls.phase();
      return createElement(Host, props);
    },
    // Stands in for the shell's clock (tested in po-native-components): it writes its text node, never renders.
    LiveDuration: ({ clock }: { clock: (now: number) => { text: string; nextMs?: number } }) => {
      calls.textRenders();
      const ref = useRef<HTMLSpanElement>(null);
      useEffect(() => {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const tick = () => {
          const reading = clock(Date.now());
          if (ref.current) ref.current.textContent = reading.text;
          if (reading.nextMs !== undefined) timer = setTimeout(tick, reading.nextMs);
        };
        tick();
        return () => clearTimeout(timer);
      }, [clock]);
      return createElement('span', { ref });
    },
  };
});

import { RUNNING_WORKFLOW } from '../../src/extensions/workspaces/sessions/(frontend)/_components/dynamicWorkflow.fixtures';
import { DynamicWorkflowPanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/DynamicWorkflowPanel.native';
import { DynamicWorkflowView } from '../../src/extensions/workspaces/sessions/(frontend)/_components/DynamicWorkflowView.native';
import {
  dynamicWorkflows,
  dynamicWorkflowRunsChannel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/dynamicWorkflowStore.native';

// React DOM mocks prove effect lifetimes and reconciliation, not native frame performance.
const domClient = 'react-dom/client';
const {
  createRoot,
}: {
  createRoot(container: Element): { render(children: ReactNode): void; unmount(): void };
} = await import(domClient);
let root: ReturnType<typeof createRoot>;
let container: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  vi.useFakeTimers();
  vi.setSystemTime(100_000);
  calls.phase.mockClear();
  calls.textRenders.mockClear();
  dynamicWorkflows.reset();
  container = document.createElement('div');
  root = createRoot(container);
});
afterEach(async () => {
  await act(async () => root.unmount());
  dynamicWorkflows.reset();
  vi.useRealTimers();
});

it('uses no idle clock and ages running text without reconciliation', async () => {
  await act(async () => root.render(createElement(DynamicWorkflowPanel, slotPropsFixture({ sessionId: 's' }).props)));
  expect(vi.getTimerCount()).toBe(0);
  const run = { ...structuredClone(RUNNING_WORKFLOW), startedAt: 100_000, finishedAt: undefined };
  await act(async () =>
    dynamicWorkflowRunsChannel.apply('s', { version: 1, revision: 1, sessionId: 's', runs: [run] }),
  );
  expect(container.textContent).toContain('0s');
  expect(vi.getTimerCount()).toBe(1);
  const renders = calls.phase.mock.calls.length;
  const textRenders = calls.textRenders.mock.calls.length;
  await act(async () => vi.advanceTimersByTimeAsync(2000));
  expect(container.textContent).toContain('2s');
  expect(calls.phase).toHaveBeenCalledTimes(renders);
  expect(calls.textRenders).toHaveBeenCalledTimes(textRenders);
  await act(async () =>
    dynamicWorkflowRunsChannel.apply('s', {
      version: 1,
      revision: 2,
      sessionId: 's',
      runs: [{ ...run, status: 'completed', finishedAt: 107_000 }],
    }),
  );
  expect(vi.getTimerCount()).toBe(0);
});

it('does not tick deterministic stories, and expanded phase durations clean up on collapse/unmount', async () => {
  const run = structuredClone(RUNNING_WORKFLOW);
  const render = (fixed: boolean, expanded: boolean) =>
    createElement(DynamicWorkflowView, {
      runs: [run],
      onOpenAgent: () => undefined,
      ...(fixed ? { now: 100_000 } : {}),
      defaultExpandedKeys: expanded ? run.groups.flatMap((group) => group.items.map((item) => item.key)) : [],
    });
  await act(async () => root.render(render(true, true)));
  expect(vi.getTimerCount()).toBe(0);
  await act(async () => root.render(render(false, true)));
  const expandedClocks = vi.getTimerCount();
  expect(expandedClocks).toBeGreaterThan(1);
  await act(async () => container.querySelectorAll('button').forEach((button) => button.click()));
  expect(vi.getTimerCount()).toBe(1);
  await act(async () => root.unmount());
  expect(vi.getTimerCount()).toBe(0);
});
