import { createElement, type ReactElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { SubagentRun } from '../../src/types/webSubagents';

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (value: unknown) => [value, vi.fn()],
  useCallback: (callback: unknown) => callback,
}));
vi.mock('react-native', () => ({
  FlatList: 'FlatList',
  Pressable: 'Pressable',
  Text: 'Text',
  View: 'View',
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => new Proxy({}, { get: () => () => ({}) }) } }));
vi.mock('@agimon-ai/po-native-components', () =>
  Object.fromEntries([
    ...[
      'AgentAvatar',
      'Button',
      'DropdownMenu',
      'DropdownMenuContent',
      'DropdownMenuItem',
      'DropdownMenuSeparator',
      'DropdownMenuTrigger',
      'EmptyState',
      'KebabIcon',
      'LoadingState',
      'Panel',
      'Sheet',
      'SheetBody',
      'SheetContent',
      'SheetHeader',
      'SheetTitle',
      'StatusBadge',
      'LiveDuration',
      'UsersIcon',
    ].map((name) => [name, name]),
    ['STATUS_EDGE', {}],
    ['fontOf', () => 'sans'],
  ]),
);

import {
  CompactAgents,
  CompactRunDetails,
  RunElapsed,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/CompactAgents.native';

const run = (state: SubagentRun['state'] = 'running'): SubagentRun => ({
  runId: state,
  agent: 'reviewer',
  state,
  rawState: state,
  task: 'Full prompt\nSecond line',
  cwd: '/workspace',
  startedAt: 0,
  lastUpdate: 60_000,
  tail: [],
});
type Node = ReactElement<Record<string, unknown>>;
function nodes(input: ReactNode): Node[] {
  if (Array.isArray(input)) return input.flatMap(nodes);
  if (!input || typeof input !== 'object' || !('props' in input)) return [];
  const node = input as Node;
  if (typeof node.type === 'function')
    return nodes((node.type as (props: Record<string, unknown>) => ReactNode)(node.props));
  return [node, ...nodes(node.props.children as ReactNode)];
}
function text(input: ReactNode): string {
  if (Array.isArray(input)) return input.map(text).join('');
  if (typeof input === 'string' || typeof input === 'number') return String(input);
  if (!input || typeof input !== 'object' || !('props' in input)) return '';
  return text((input as Node).props.children as ReactNode);
}
afterEach(() => {
  vi.useRealTimers();
});

type Clock = (now: number) => { text: string; nextMs?: number };
const clockOf = (props: Parameters<typeof RunElapsed>[0]): Clock =>
  (RunElapsed(props) as ReactElement<{ clock: Clock }>).props.clock;

describe('compact agents production composition', () => {
  it('windows large data with stable run keys and distinct queued/stopped counts', () => {
    const items = Array.from({ length: 200 }, (_, i) => ({ ...run(), runId: String(i) }));
    items[0] = run('queued');
    items[1] = run('stopped');
    const list = nodes(createElement(CompactAgents, { items, onAction: vi.fn() })).find((n) => n.type === 'FlatList')!;
    expect(list.props.data).toBe(items);
    expect(list.props.initialNumToRender).toBe(8);
    expect((list.props.keyExtractor as (item: SubagentRun) => string)(items[99])).toBe('99');
    // Zero counts are omitted so the tally reads at a glance.
    expect(text(list.props.ListHeaderComponent as ReactNode)).toContain('1 queued · 198 running · 1 stopped');
    // A list render does not eagerly build any of its 200 rows.
    expect(nodes(createElement(CompactAgents, { items, onAction: vi.fn() })).some((n) => n.type === 'Panel')).toBe(
      false,
    );
  });

  it('offers the only launch inside the empty card while there are no runs', () => {
    const onAction = vi.fn();
    const list = nodes(createElement(CompactAgents, { allowed: true, items: [], onAction })).find(
      (n) => n.type === 'FlatList',
    )!;
    expect(
      nodes(list.props.ListHeaderComponent as ReactNode).some((n) => n.props.testID === 'compact-agent-launch'),
    ).toBe(false);
    const empty = list.props.ListEmptyComponent as Node;
    expect(empty.type).toBe('EmptyState');
    expect(empty.props).toMatchObject({ title: 'No runs yet' });
    const action = empty.props.action as { label: string; testId: string; onAction: () => void };
    expect(action).toMatchObject({ label: 'New agent run', testId: 'compact-agent-launch' });
    action.onAction();
    expect(onAction).toHaveBeenCalledWith('launch');
  });

  it('shows a loading state, not the empty card, until the fleet is first reported', () => {
    const list = nodes(createElement(CompactAgents, { items: [], loading: true, onAction: vi.fn() })).find(
      (n) => n.type === 'FlatList',
    )!;
    const placeholder = list.props.ListEmptyComponent as Node;
    expect(placeholder.type).toBe('LoadingState');
    expect(placeholder.props).toMatchObject({ label: 'Loading agent runs' });
    expect(text(list.props.ListHeaderComponent as ReactNode)).not.toContain('No runs yet');
  });

  it('routes row/menu actions and preserves stop failure and withheld prompt', () => {
    const item = { ...run(), promptWithheld: true };
    const onAction = vi.fn();
    const list = nodes(
      createElement(CompactAgents, {
        items: [item],
        stopError: 'Stop refused',
        stopErrorRunId: item.runId,
        stoppingRunIds: [item.runId],
        onAction,
      }),
    ).find((n) => n.type === 'FlatList')!;
    const row = (list.props.renderItem as (arg: { item: SubagentRun }) => ReactNode)({ item });
    const rendered = nodes(row);
    expect(rendered.map((n) => text(n.props.children as ReactNode)).join(' ')).toContain('Prompt withheld');
    expect(rendered.map((n) => text(n.props.children as ReactNode)).join(' ')).not.toContain('Full prompt');
    const press = rendered.find((n) => n.type === 'Pressable')!;
    (press.props.onPress as () => void)();
    expect(onAction).toHaveBeenCalledWith('thread', item);
    const menu = rendered.filter((n) => n.type === 'DropdownMenuItem');
    (menu[1].props.onSelect as () => void)();
    expect(onAction).toHaveBeenCalledWith('details', item);
    expect(menu[2].props.disabled).toBe(true);
    expect(
      rendered.some(
        (n) => n.props.accessibilityRole === 'alert' && text(n.props.children as ReactNode) === 'Stop refused',
      ),
    ).toBe(true);
  });

  it('keeps full prompt/report/failure, current action, stop/clear and dismissal in details', () => {
    const item = {
      ...run('failed'),
      summary: 'Full report\nMore report',
      error: 'Failure detail',
      currentTool: 'Reading file',
    };
    const onAction = vi.fn();
    const onClose = vi.fn();
    const rendered = nodes(createElement(CompactRunDetails, { item, stopping: false, now: 60_000, onAction, onClose }));
    const all = rendered.map((n) => text(n.props.children as ReactNode)).join(' ');
    for (const value of [item.task, item.summary, item.error, item.currentTool]) expect(all).toContain(value);
    const footer = rendered.find((n) => n.type === 'SheetContent')!.props.footer as ReactNode;
    const [openThread, control] = nodes(footer).filter((n) => n.type === 'Button');
    (openThread!.props.onPress as () => void)();
    expect(onAction).toHaveBeenCalledWith('thread', item);
    (control!.props.onPress as () => void)();
    expect(onAction).toHaveBeenCalledWith('clear', item);
    (rendered.find((n) => n.type === 'Sheet')!.props.onOpenChange as (open: boolean) => void)(false);
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('ages only an active run, on the minute, and freezes terminal, inactive and pinned clocks', () => {
    for (const state of ['done', 'failed', 'stopped'] as const) {
      expect(clockOf({ item: run(state) })(120_000)).toEqual({ text: '1m' });
    }
    expect(clockOf({ item: run(), active: false })(60_000)).toEqual({ text: '1m' });
    expect(clockOf({ item: run(), now: 60_000 })(600_000)).toEqual({ text: '1m' });
    for (const state of ['running', 'queued'] as const) {
      const clock = clockOf({ item: run(state) });
      expect(clock(60_000)).toEqual({ text: '1m', nextMs: 60_000 });
      expect(clock(90_000)).toEqual({ text: '1m', nextMs: 30_000 });
      expect(clock(120_000)).toEqual({ text: '2m', nextMs: 60_000 });
    }
  });
});

vi.mock('@agimon-ai/po-core/native', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-core/native')>();
  return { ...actual, useT: () => actual.t, useLocale: () => 'en' };
});
