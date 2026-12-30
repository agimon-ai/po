import { parsePoApprovalPrompt } from '@agimon-ai/po-core/web';
import { beforeEach, expect, it, vi } from 'vitest';

import { parseApprovalActivity } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityModel';
import {
  approvalVoiceFixture,
  askCard,
  humanCard,
  objectiveProposal,
  interruptedObjective,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalFixtures';
import type { ApprovalCardWire } from '../../src/types/approvalActivity';

// Drive the real card handlers with host primitives stubbed, not a second decision model.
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
        state[slot] = next;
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
      'Button',
      'Textarea',
      'ChevronLeftIcon',
      'ChevronRightIcon',
      'ChevronDownIcon',
      'DropdownMenu',
      'DropdownMenuTrigger',
      'DropdownMenuContent',
      'DropdownMenuRadioGroup',
      'DropdownMenuRadioItem',
    ].map((name) => [name, name]),
  ),
);

type Node = {
  type: unknown;
  props: {
    children?: unknown;
    onPress?: () => void;
    onChangeText?: (text: string) => void;
    value?: string;
    disabled?: boolean;
    numberOfLines?: number;
  };
};
function nodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!value || typeof value !== 'object' || !('props' in value)) return [];
  const node = value as Node;
  if (typeof node.type === 'function') return nodes(node.type(node.props));
  return [node, ...nodes(node.props.children)];
}
const base = new URL(
  '../../src/extensions/workspaces/sessions/(frontend)/_components/ApprovalActivitySection.native',
  import.meta.url,
).href;
const decide = vi.fn();
beforeEach(() => {
  state.length = 0;
  decide.mockClear();
});
async function fixture() {
  const { ApprovalActivitySection }: { ApprovalActivitySection: (props: Record<string, unknown>) => unknown } =
    await import(/* @vite-ignore */ base + '.tsx');
  const [card, interrupted] = parseApprovalActivity(
    { approvals: [objectiveProposal, interruptedObjective] },
    parsePoApprovalPrompt,
  )!.approvals as [ApprovalCardWire, ApprovalCardWire];
  const render = (overrides: Partial<ApprovalCardWire> = {}, offline = false) => {
    index = 0;
    const view = nodes(
      ApprovalActivitySection({
        approvals: [{ ...card, ...overrides }],
        offline,
        onDecide: decide,
        onDismiss: vi.fn(),
      }),
    );
    return {
      view,
      button: (label: string) => view.find((n) => n.type === 'Button' && n.props.children === label)?.props,
      input: view.find((n) => n.type === 'Textarea')?.props,
      content: view.find((n) => n.props.children === card.content)?.props,
    };
  };
  return { card, interrupted, render };
}

it('expands the exact objective evidence and returns feedback only on the matching request after reconnect', async () => {
  const { card, render } = await fixture();
  expect(card.content).toContain('Objectives before');
  expect(card.content).toContain('Report link per sweep');
  const settings = card.details?.find((d) => d.label === 'Settings revision')?.value;
  expect(settings).toMatch(/^[a-f0-9]{64}$/u);
  const first = render();
  expect(first.view.some((n) => n.props.children === settings)).toBe(true);
  expect(first.content?.numberOfLines).toBeGreaterThan(0);
  first.button('Show all {count} lines')!.onPress!();
  expect(render().content?.numberOfLines).toBeUndefined();
  render().button('Reject')!.onPress!();
  render().input!.onChangeText!('  Include a report link  ');
  const disconnected = render({}, true);
  expect(disconnected.button('Send rejection')?.disabled).toBe(true);
  disconnected.button('Send rejection')!.onPress!();
  expect(decide).not.toHaveBeenCalled();
  render().button('Send rejection')!.onPress!();
  expect(decide).toHaveBeenCalledExactlyOnceWith(card, 'deny', 'Include a report link');
});
it('never transfers feedback to a replacement proposal or replays interrupted decisions', async () => {
  const { card, render, interrupted } = await fixture();
  render().button('Reject')!.onPress!();
  render().input!.onChangeText!('Old revision only');
  const changed = { revision: card.revision + 1 };
  const stale = render(changed);
  expect(stale.button('Send rejection')?.disabled).toBe(true);
  stale.button('I reviewed it')!.onPress!();
  expect(render(changed).input?.value).toBe('');
  const uncertain = render(interrupted);
  expect(uncertain.view.some((n) => n.props.children === interrupted.reason)).toBe(true);
  expect(uncertain.button('Approve')).toBeUndefined();
  expect(uncertain.button('Send rejection')).toBeUndefined();
  expect(decide).not.toHaveBeenCalled();
});

it('renders spoken answers only on the exact armed, actionable activity card', async () => {
  const { ApprovalActivitySection } = await import(/* @vite-ignore */ base + '.tsx');
  const hasHint = (props: Record<string, unknown>) => {
    index = 0;
    return nodes(
      ApprovalActivitySection({
        approvals: [askCard],
        voice: approvalVoiceFixture(askCard, askCard),
        onDecide: decide,
        onDismiss: vi.fn(),
        ...props,
      }),
    ).some((node) => node.props.children === 'Or say “approve” or “deny”.');
  };
  expect(hasHint({})).toBe(true);
  expect(hasHint({ voice: approvalVoiceFixture(askCard) })).toBe(false);
  expect(hasHint({ approvals: [askCard, humanCard] })).toBe(false);
  expect(hasHint({ offline: true })).toBe(false);
  expect(hasHint({ handoff: { transient: true, feedback: () => '' } })).toBe(false);
  expect(hasHint({ approvals: [{ ...askCard, revision: 2 }] })).toBe(false);
});

it('bounds long approval content in a nested ScrollView that pauses auto-defer while scrolling', async () => {
  const { ApprovalActivitySection } = await import(/* @vite-ignore */ base + '.tsx');
  const pause = vi.fn();
  const longCard = {
    ...askCard,
    content: Array.from({ length: 80 }, (_, line) => `Line ${line + 1}: check release artifact`).join('\n'),
  };
  index = 0;
  const view = nodes(
    ApprovalActivitySection({
      approvals: [longCard],
      handoff: {
        transient: false,
        pause,
        busy: () => false,
        transfer: vi.fn(),
        feedback: () => '',
        setFeedback: vi.fn(),
      },
      onDecide: decide,
      onDismiss: vi.fn(),
    }),
  );
  const scroller = view.find(
    (node) => node.type === 'ScrollView' && (node.props as { testID?: string }).testID === 'approval-content-scroll',
  );
  expect(scroller).toBeDefined();
  const props = scroller!.props as {
    nestedScrollEnabled?: boolean;
    style?: { maxHeight?: number }[];
    onScrollBeginDrag?: () => void;
    onScrollEndDrag?: () => void;
    onTouchStart?: () => void;
    onTouchEnd?: () => void;
  };
  expect(props.nestedScrollEnabled).toBe(true);
  expect(props.style?.some((entry) => typeof entry?.maxHeight === 'number' && entry.maxHeight <= 320)).toBe(true);
  props.onScrollBeginDrag?.();
  expect(pause).toHaveBeenCalledWith('preview', true);
  props.onScrollEndDrag?.();
  expect(pause).toHaveBeenCalledWith('preview', false);
  props.onTouchStart?.();
  expect(pause).toHaveBeenCalledWith('preview', true);
  props.onTouchEnd?.();
  expect(pause).toHaveBeenCalledWith('preview', false);
});
