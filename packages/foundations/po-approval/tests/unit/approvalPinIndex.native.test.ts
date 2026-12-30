import { parsePoApprovalPrompt } from '@agimon-ai/po-core/web';
import { beforeEach, expect, it, vi } from 'vitest';

import { parseApprovalActivity } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityModel';
import { reportCard } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalFixtures';
import type { ApprovalCardWire } from '../../src/types/approvalActivity';

// Drive the real native card with host primitives stubbed, as approvalObjective.native.test.ts does.
const state: unknown[] = [];
let index = 0;
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useEffect: (effect: () => void) => effect(),
  useSyncExternalStore: (_subscribe: unknown, read: () => unknown) => read(),
  useState(initial: unknown) {
    const slot = index++;
    if (!(slot in state)) state[slot] = typeof initial === 'function' ? initial() : initial;
    return [
      state[slot],
      (next: unknown) => {
        state[slot] = typeof next === 'function' ? (next as (value: unknown) => unknown)(state[slot]) : next;
      },
    ];
  },
}));
vi.mock('@agimon-ai/po-core/native', () => ({ useT: () => (_key: string, text: string) => text }));
vi.mock('react-native', () => ({
  ScrollView: 'ScrollView',
  View: 'View',
  Text: 'Text',
  useWindowDimensions: () => ({ width: 390, height: 844, scale: 1, fontScale: 1 }),
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () =>
  Object.fromEntries(
    [
      'ArrowRightIcon',
      'Button',
      'ChevronDownIcon',
      'ChevronLeftIcon',
      'ChevronRightIcon',
      'DropdownMenu',
      'DropdownMenuContent',
      'DropdownMenuRadioGroup',
      'DropdownMenuRadioItem',
      'DropdownMenuTrigger',
      'Markdown',
      'Sheet',
      'SheetBody',
      'SheetClose',
      'SheetContent',
      'SheetFooter',
      'SheetHeader',
      'SheetTitle',
      'SheetTrigger',
      'Textarea',
    ].map((name) => [name, name]),
  ),
);

type Node = { type: unknown; props: { children?: unknown; onPress?: () => void; testID?: string } };
function nodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!value || typeof value !== 'object' || !('props' in value)) return [];
  const node = value as Node;
  if (typeof node.type === 'function') return nodes((node.type as (props: unknown) => unknown)(node.props));
  return [node, ...nodes(node.props.children)];
}

beforeEach(() => {
  state.length = 0;
});

it('opens the first listed file at its evidence pin, never the report pin at index 0', async () => {
  const { ApprovalActivitySection } =
    (await import('../../src/extensions/workspaces/sessions/(frontend)/_components/ApprovalActivitySection.native')) as unknown as {
      ApprovalActivitySection: (props: Record<string, unknown>) => unknown;
    };
  const [card] = parseApprovalActivity({ approvals: [reportCard] }, parsePoApprovalPrompt)!.approvals as [
    ApprovalCardWire,
  ];
  expect(card.pinnedArtifacts?.[0]).toMatchObject({ pinIndex: 0, role: 'report' });
  const renderArtifact = vi.fn(() => 'preview');
  const render = () => {
    index = 0;
    return nodes(ApprovalActivitySection({ approvals: [card], onDecide: vi.fn(), onDismiss: vi.fn(), renderArtifact }));
  };
  const chip = (view: Node[], position: number) =>
    view.find((node) => node.props.testID === `approval-artifact-chip-${position}`)!.props;

  chip(render(), 0).onPress!();
  render();
  expect(renderArtifact).toHaveBeenLastCalledWith('evidence/checks.log', card, 1);
  expect(renderArtifact).not.toHaveBeenCalledWith(expect.anything(), card, 0);

  chip(render(), 2).onPress!();
  render();
  expect(renderArtifact).toHaveBeenLastCalledWith('evidence/approval-tab.png', card, 3);
});

it('shows the unavailable fallback instead of loading pin 0 when a file was never pinned', async () => {
  const { ApprovalActivitySection } =
    (await import('../../src/extensions/workspaces/sessions/(frontend)/_components/ApprovalActivitySection.native')) as unknown as {
      ApprovalActivitySection: (props: Record<string, unknown>) => unknown;
    };
  const [parsed] = parseApprovalActivity({ approvals: [reportCard] }, parsePoApprovalPrompt)!.approvals as [
    ApprovalCardWire,
  ];
  const card = {
    ...parsed,
    pinnedArtifacts: parsed.pinnedArtifacts?.filter((pin) => pin.path !== 'evidence/checks.log'),
  };
  const renderArtifact = vi.fn(() => 'preview');
  const render = () => {
    index = 0;
    return nodes(ApprovalActivitySection({ approvals: [card], onDecide: vi.fn(), onDismiss: vi.fn(), renderArtifact }));
  };
  render().find((node) => node.props.testID === 'approval-artifact-chip-0')!.props.onPress!();
  const view = render();
  expect(renderArtifact).not.toHaveBeenCalled();
  expect(view.some((node) => node.props.children === 'This artifact is unavailable.')).toBe(true);
});

it('opens a plan as unpaged Markdown and keeps its exact source one tap away', async () => {
  const { ApprovalActivitySection } =
    (await import('../../src/extensions/workspaces/sessions/(frontend)/_components/ApprovalActivitySection.native')) as unknown as {
      ApprovalActivitySection: (props: Record<string, unknown>) => unknown;
    };
  const [parsed] = parseApprovalActivity({ approvals: [reportCard] }, parsePoApprovalPrompt)!.approvals as [
    ApprovalCardWire,
  ];
  const content = '# Plan\n\n<!-- hidden -->\n\nShip it.';
  const card = { ...parsed, operation: { kind: 'tool', name: 'complete_plan' }, content };
  const render = () => {
    index = 0;
    return nodes(ApprovalActivitySection({ approvals: [card], onDecide: vi.fn(), onDismiss: vi.fn() }));
  };
  const view = render();
  expect(view.find((node) => node.type === 'Markdown')!.props).toMatchObject({ text: content, initialPage: Infinity });
  expect(view.some((node) => String(node.props.children).startsWith('This plan contains HTML'))).toBe(true);
  view.find((node) => node.props.children === 'View source')!.props.onPress!();
  const source = render();
  expect(source.some((node) => node.type === 'Markdown')).toBe(false);
  expect(source.some((node) => node.type === 'Text' && node.props.children === content)).toBe(true);
});
