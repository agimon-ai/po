import type { ReactElement, ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

// A small hook recorder: state survives between calls in call order, effects never run.
const hooks = vi.hoisted(() => ({ slots: [] as unknown[], cursor: 0 }));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!(index in hooks.slots)) hooks.slots[index] = typeof initial === 'function' ? initial() : initial;
    return [hooks.slots[index], (next: unknown) => (hooks.slots[index] = next)];
  },
  useEffect: () => undefined,
  useLayoutEffect: () => undefined,
  useRef: (current: unknown) => ({ current }),
  useCallback: (callback: unknown) => callback,
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));
vi.mock('react-native', () => ({ ScrollView: 'ScrollView', Text: 'Text', View: 'View', FlatList: 'FlatList' }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => new Proxy({}, { get: () => () => ({}) }) } }));
vi.mock('@agimon-ai/po-native-components', () =>
  Object.fromEntries([
    ...[
      'AgentAvatar',
      'Badge',
      'Button',
      'ChevronDownIcon',
      'Dot',
      'DropdownMenu',
      'DropdownMenuContent',
      'DropdownMenuItem',
      'DropdownMenuSeparator',
      'DropdownMenuTrigger',
      'EmptyState',
      'Input',
      'KebabIcon',
      'ListRow',
      'LiveDuration',
      'Panel',
      'SearchIcon',
      'SegmentedControl',
      'SendIcon',
      'Sheet',
      'SheetBody',
      'SheetContent',
      'SheetHeader',
      'SheetTitle',
      'StatusBadge',
      'Textarea',
      'UsersIcon',
    ].map((name) => [name, name]),
    ['STATUS_EDGE', {}],
    ['fontOf', () => 'sans'],
  ]),
);

import {
  AgentThreadPanel,
  SubagentsPanel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/SubagentsPanel.native';
import { TaskRunView } from '../../src/extensions/workspaces/sessions/(frontend)/_components/TaskRun.native';
import {
  openCatalog,
  subagentCatalogChannel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/catalogStore.native';

type Node = ReactElement<Record<string, unknown>>;
function nodes(input: ReactNode): Node[] {
  if (Array.isArray(input)) return input.flatMap(nodes);
  if (!input || typeof input !== 'object' || !('props' in input)) return [];
  const node = input as Node;
  return [node, ...nodes(node.props.children as ReactNode)];
}

const agent = (name: string, description: string) => ({
  name,
  description,
  filePath: `/${name}.md`,
  source: 'project',
  fallbackModels: [],
  tools: [],
  skills: [],
  extensions: [],
  defaultContext: 'fresh',
});

/** Renders the catalog sheet the panel mounts, reusing its recorded hook state. */
function renderCatalog(sessionId: string): Node[] {
  hooks.cursor = 0;
  const panel = SubagentsPanel({ sessionId, canInteract: true } as never) as Node;
  const sheet = nodes(panel).find((node) => typeof node.type === 'function' && node.type.name === 'AgentCatalog')!;
  hooks.cursor = 100;
  return nodes((sheet.type as (props: unknown) => ReactNode)(sheet.props));
}

describe('native agent catalog with a filter that matches nothing', () => {
  it('says no agents match and clears the filter back to the full list', () => {
    hooks.slots = [];
    subagentCatalogChannel.apply(
      'catalog-s',
      subagentCatalogChannel.parse({
        cwd: 'w',
        agents: [agent('reviewer', 'Reviews diffs'), agent('planner', 'Plans work')],
      })!,
    );
    openCatalog('catalog-s');

    let tree = renderCatalog('catalog-s');
    expect(tree.filter((node) => node.type === 'ListRow')).toHaveLength(2);
    expect(tree.some((node) => node.props.testID === 'catalog-no-match')).toBe(false);

    (tree.find((node) => node.type === 'Input')!.props.onChangeText as (text: string) => void)('zzz');
    tree = renderCatalog('catalog-s');
    expect(tree.filter((node) => node.type === 'ListRow')).toHaveLength(0);
    const empty = tree.find((node) => node.props.testID === 'catalog-no-match')!;
    expect(empty.type).toBe('EmptyState');
    expect(empty.props).toMatchObject({ size: 'compact', title: 'No matching agents' });

    const clear = empty.props.secondaryAction as { label: string; onAction: () => void };
    expect(clear.label).toBe('Clear filter');
    clear.onAction();
    tree = renderCatalog('catalog-s');
    expect(tree.filter((node) => node.type === 'ListRow')).toHaveLength(2);
    expect(tree.some((node) => node.props.testID === 'catalog-no-match')).toBe(false);
  });
});

vi.mock('@agimon-ai/po-core/native', async (original) => {
  const actual = await original<typeof import('@agimon-ai/po-core/native')>();
  return { ...actual, useT: () => actual.t };
});

it('keeps native task recovery session-bound and does not draft from run output', () => {
  hooks.slots = [];
  hooks.cursor = 0;
  const handoffComposerDraft = vi.fn();
  const openTransientTab = vi.fn();
  const returnTab = { id: 'task', label: 'Tasks', panel: () => null };
  const initialRun = {
    runId: 'r',
    agent: 'calendar',
    state: 'failed',
    promptWithheld: true,
    error: 'secret',
    task: 'private',
    tail: ['secret'],
  };
  const taskContext = { taskRef: '#7', title: 'Check Calendar', followUpDraft: 'Review #7.' };
  const panel = AgentThreadPanel({
    sessionId: 'native-task',
    runId: 'r',
    initialRun,
    taskContext,
    returnTab,
    canInteract: true,
    handoffComposerDraft,
    openTransientTab,
  } as never);
  if (!panel || typeof panel !== 'object' || !('props' in panel)) throw new Error('Missing task recovery panel');
  expect(panel.type).toBe(TaskRunView);
  const tree = nodes(TaskRunView(panel.props as Parameters<typeof TaskRunView>[0]));
  expect(JSON.stringify(tree)).not.toMatch(/private|secret/);
  const buttons = tree.filter((n) => n.type === 'Button');
  const press = (i: number) => (buttons[i]!.props.onPress as () => void)();
  press(1);
  press(1);
  expect(handoffComposerDraft).toHaveBeenCalledExactlyOnceWith('Review #7.');
  press(0);
  expect(openTransientTab).toHaveBeenCalledWith(returnTab);
});

it('renders native child chrome with a scoped draft, live actions, and positive read authorization', async () => {
  const { subagents, subagentRunsChannel: feed } =
    await import('../../src/extensions/workspaces/sessions/(frontend)/_lib/subagentsStore.native');
  const sessionId = 'remote/session';
  const runId = 'run-8f211';
  const run = { runId, agent: 'po-planner', task: 'Review', state: 'running' };
  feed.apply(sessionId, feed.parse({ runs: [run, { ...run, runId: 'run-8f212' }] })!);
  const renderChildConversation = vi.fn(() => null);
  const renderThread = vi.fn();
  const panel = (authorization: string, canInteract = true, connection = 'connected') => {
    hooks.cursor = 0;
    hooks.slots = [];
    void AgentThreadPanel({
      sessionId,
      runId,
      canInteract,
      ownerLiveStatus: { authorization, connection, freshness: 'live', authGeneration: 'a' },
      renderChildConversation,
      renderThread,
    } as never);
  };
  panel('interactive');
  expect(renderChildConversation).toHaveBeenLastCalledWith(
    expect.objectContaining({
      source: { kind: 'thread', threadId: runId },
      identity: expect.objectContaining({ shortId: '#8f211' }),
      steer: expect.objectContaining({ draftTarget: { hostId: 'remote', kind: 'team-run', key: runId } }),
      menu: [expect.objectContaining({ id: 'stop', confirm: expect.objectContaining({ confirmLabel: 'Stop' }) })],
    }),
  );
  for (const authorization of ['read-only', 'cached-authorized', 'interactive']) {
    panel(authorization, false);
    expect(renderChildConversation).toHaveBeenLastCalledWith(
      expect.objectContaining({ steer: undefined, menu: undefined }),
    );
  }
  panel('interactive', true, 'offline');
  expect(renderChildConversation).toHaveBeenLastCalledWith(
    expect.objectContaining({ steer: undefined, menu: undefined }),
  );
  renderChildConversation.mockClear();
  panel('denied');
  panel('unknown');
  expect(renderChildConversation).not.toHaveBeenCalled();
  expect(renderThread).not.toHaveBeenCalled();
  subagents.reset();
});
