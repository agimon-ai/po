import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { Children, isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({ expanded: undefined as boolean | undefined, setState: vi.fn() }));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => [
    typeof initial === 'boolean' ? (hooks.expanded ?? initial) : typeof initial === 'function' ? initial() : initial,
    hooks.setState,
  ],
  useEffect: () => undefined,
  useCallback: (callback: unknown) => callback,
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));
vi.mock('react-native-reanimated', () => ({
  useSharedValue: (value: string) => ({ value, set: () => undefined }),
  useAnimatedProps: (read: () => unknown) => read(),
  default: { createAnimatedComponent: () => 'AnimatedTextInput' },
}));
vi.mock('react-native', () => ({
  TextInput: 'TextInput',
  Pressable: 'Pressable',
  ScrollView: 'ScrollView',
  Text: 'Text',
  View: 'View',
}));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => new Proxy({}, { get: (_target, key) => key }) },
}));
vi.mock('@agimon-ai/po-native-components', () => ({
  Button: 'Button',
  InfoStrip: 'InfoStrip',
  Dot: 'Dot',
  StatusBadge: 'StatusBadge',
  WorkflowIcon: 'WorkflowIcon',
  // The shell's self-ageing clock, shown here at its first reading.
  LiveDuration: ({ clock }: { clock: (now: number) => { text: string } }) => clock(Date.now()).text,
  fontOf: () => '',
}));

import {
  RUNNING_WORKFLOW,
  STOPPED_WORKFLOW,
  FIXTURE_NOW,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/dynamicWorkflow.fixtures';
import {
  DynamicWorkflowPanel,
  workflowAgentTab,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/DynamicWorkflowPanel.native';
import { DynamicWorkflowView } from '../../src/extensions/workspaces/sessions/(frontend)/_components/DynamicWorkflowView.native';
import {
  dynamicWorkflows,
  dynamicWorkflowRunsChannel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/dynamicWorkflowStore.native';
import activity from '../../src/extensions/workspaces/sessions/(frontend)/activity-group/workflows.native';

// Controller callbacks and element identities only. These mocks are not device/render evidence.
function elements(node: ReactNode): ReactElement<Record<string, unknown>>[] {
  return Children.toArray(node).flatMap((child) => {
    if (!isValidElement<Record<string, unknown>>(child)) return [];
    if (typeof child.type === 'function')
      return elements((child.type as (props: Record<string, unknown>) => ReactNode)(child.props));
    return [child, ...elements(child.props.children as ReactNode)];
  });
}

beforeEach(() => {
  dynamicWorkflows.reset();
  hooks.expanded = undefined;
  hooks.setState.mockClear();
});

describe('native workflow parity', () => {
  it('lights the Workflows group while a dynamic workflow of the session runs', () => {
    expect(activity.activeSource!.isActive('s')).toBe(false);
    const props = slotPropsFixture({ sessionId: 's' }).props;
    const subscribe = vi.fn();
    const stop = activity.activeSource!.subscribe(subscribe);
    dynamicWorkflowRunsChannel.apply('s', { version: 1, revision: 1, sessionId: 's', runs: [RUNNING_WORKFLOW] });
    expect(activity.activeSource!.isActive('s')).toBe(true);
    expect(subscribe).toHaveBeenCalledOnce();
    expect(DynamicWorkflowPanel(props).props.runs[0]!.label).toBe(RUNNING_WORKFLOW.label);
    const stale = DynamicWorkflowPanel({ ...props, connected: false });
    expect(stale.props.runs[0]!.label).toBe(RUNNING_WORKFLOW.label);
    expect(elements(stale).some((element) => String(element.props.message).includes('Connection paused.'))).toBe(true);
    stop();
  });

  it('uses deterministic agent tabs and forwards original run IDs to the host transcript', () => {
    const tab = workflowAgentTab('child/a');
    expect(tab.id).toBe('dynamic-workflow-agent-thread-child%2Fa');
    expect(workflowAgentTab('child/a').id).toBe(tab.id);
    const renderThread = vi.fn(() => null);
    const Panel = tab.panel as (props: ReturnType<typeof slotPropsFixture>['props']) => ReactNode;
    void Panel({ ...slotPropsFixture().props, renderThread });
    expect(renderThread).toHaveBeenCalledWith('child/a');
    const openTransientTab = vi.fn();
    DynamicWorkflowPanel({ ...slotPropsFixture({ sessionId: 's' }).props, openTransientTab }).props.onOpenAgent(
      'live-child',
    );
    expect(openTransientTab.mock.calls[0]![0].id).toBe('dynamic-workflow-agent-thread-live-child');
  });

  it('toggles item details and opens the live phase transcript, without a synthetic agent', () => {
    const onOpenAgent = vi.fn();
    const tree = () =>
      elements(<DynamicWorkflowView runs={[RUNNING_WORKFLOW]} now={FIXTURE_NOW} onOpenAgent={onOpenAgent} />);
    const toggle = tree().find((element) => element.type === 'Pressable')!;
    expect(toggle.props.accessibilityState).toEqual({ expanded: false });
    (toggle.props.onPress as () => void)();
    expect(hooks.setState).toHaveBeenCalledWith(true);
    hooks.expanded = true;
    const link = tree().find(
      (element) =>
        typeof element.props.accessibilityLabel === 'string' && element.props.accessibilityLabel.includes('agent #'),
    )!;
    (link.props.onPress as () => void)();
    expect(onOpenAgent).toHaveBeenCalledWith(
      RUNNING_WORKFLOW.groups[0]!.items[0]!.phases[0]!.agents[0]!.runId,
      undefined,
    );
  });

  it('keeps intentional stop text quiet and real errors announced', () => {
    const run = { ...structuredClone(STOPPED_WORKFLOW), error: 'Stop reason' };
    let nodes = elements(<DynamicWorkflowView runs={[run]} now={FIXTURE_NOW} onOpenAgent={vi.fn()} />);
    expect(nodes.some((element) => element.props.children === 'Stop reason')).toBe(false);
    run.status = 'failed';
    nodes = elements(<DynamicWorkflowView runs={[run]} now={FIXTURE_NOW} onOpenAgent={vi.fn()} />);
    expect(nodes.some((element) => element.props.children === 'Stop reason')).toBe(false);
    expect(
      nodes.find((element) => String(element.props.children).includes('finish this workflow run.'))!.props,
    ).toMatchObject({
      style: 'error',
      accessibilityRole: 'alert',
    });
  });
});
