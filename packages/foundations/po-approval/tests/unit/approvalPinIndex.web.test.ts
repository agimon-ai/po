import { parsePoApprovalPrompt } from '@agimon-ai/po-core/web';
import { beforeEach, expect, it, vi } from 'vitest';

import type { ApprovalActivitySectionProps } from '../../src/extensions/workspaces/sessions/(frontend)/_components/ApprovalActivitySection.types';
import { parseApprovalActivity } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalActivityModel';
import {
  desktopCard,
  desktopDetails,
  desktopSource,
  askCard,
  approvedCard,
  goneCard,
  runningCard,
  interruptedCard,
  escalationCard,
  reportCard,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalFixtures';
import type { ApprovalCardWire } from '../../src/types/approvalActivity';

// Walk the real web card with its primitives stubbed; every ArtifactPreview renders, open or not.
const state: unknown[] = [];
let index = 0;
beforeEach(() => {
  state.length = 0;
});
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useId: () => 'id',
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
vi.mock('@agimon-ai/po-core/web', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/web')>()),
  useT: () => (_key: string, text: string) => text,
}));
vi.mock('@agimon-ai/po-web-components', () =>
  Object.fromEntries(
    [
      'ArrowRightIcon',
      'Button',
      'ChevronDownIcon',
      'ChevronLeftIcon',
      'ChevronRightIcon',
      'Dialog',
      'DialogContent',
      'DialogHeader',
      'DialogTitle',
      'DialogTrigger',
      'DropdownMenu',
      'DropdownMenuContent',
      'DropdownMenuRadioGroup',
      'DropdownMenuRadioItem',
      'DropdownMenuTrigger',
      'EmptyState',
      'Textarea',
    ].map((name) => [name, name]),
  ),
);

type Node = {
  type: unknown;
  props: {
    children?: unknown;
    disabled?: boolean;
    onClick?: () => void;
    value?: string;
    onChange?: (event: { target: { value: string } }) => void;
    action?: { onAction: () => void };
    'data-testid'?: string;
    'aria-label'?: string;
    onKeyDown?: (event: object) => void;
  };
};
function nodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!value || typeof value !== 'object' || !('props' in value)) return [];
  const node = value as Node;
  if (typeof node.type === 'function') return nodes((node.type as (props: unknown) => unknown)(node.props));
  return [node, ...nodes(node.props.children)];
}

async function render(props: Partial<ApprovalActivitySectionProps> = {}) {
  const { ApprovalActivitySection } =
    await import('../../src/extensions/workspaces/sessions/(frontend)/_components/ApprovalActivitySection');
  index = 0;
  const view = nodes(
    ApprovalActivitySection({ approvals: [askCard], onDecide: vi.fn(), onDismiss: vi.fn(), ...props }),
  );
  return {
    button: (label: string) =>
      view.find((n) => n.type === 'Button' && (n.props.children === label || n.props['aria-label'] === label))?.props,
    field: view.find((n) => n.type === 'Textarea')?.props,
    has: (text: string) => view.some((n) => n.props.children === text),
    byId: (id: string) => view.find((n) => n.props['data-testid'] === id)?.props,
  };
}

it('previews each listed file at its evidence pin, never the report pin at index 0', async () => {
  const [card] = parseApprovalActivity({ approvals: [reportCard] }, parsePoApprovalPrompt)!.approvals as [
    ApprovalCardWire,
  ];
  expect(card.pinnedArtifacts?.[0]).toMatchObject({ pinIndex: 0, role: 'report' });
  const renderArtifact = vi.fn(() => 'preview');
  await render({ approvals: [card], renderArtifact });
  expect(renderArtifact).toHaveBeenCalledWith('evidence/checks.log', card, 1);
  expect(renderArtifact).toHaveBeenCalledWith('evidence/follow-ups.md', card, 8);
  expect(renderArtifact).not.toHaveBeenCalledWith(expect.anything(), card, 0);
});

it('shows the unavailable fallback instead of loading pin 0 when a file was never pinned', async () => {
  const [parsed] = parseApprovalActivity({ approvals: [reportCard] }, parsePoApprovalPrompt)!.approvals as [
    ApprovalCardWire,
  ];
  const card = {
    ...parsed,
    pinnedArtifacts: parsed.pinnedArtifacts?.filter((pin) => pin.path !== 'evidence/checks.log'),
  };
  const renderArtifact = vi.fn(() => 'preview');
  const view = await render({ approvals: [card], renderArtifact });
  expect(renderArtifact).not.toHaveBeenCalledWith('evidence/checks.log', expect.anything(), expect.anything());
  expect(view.has('This artifact is unavailable.')).toBe(true);
});

it('requires a fresh review if a request changes before approval', async () => {
  const onDecide = vi.fn();
  const updated = { ...askCard, revision: askCard.revision + 1, title: 'Send to a different recipient?' };
  await render({ onDecide });
  const refresh = () => render({ approvals: [updated], onDecide });
  const changed = await refresh();
  expect(changed.button('Approve')?.disabled).toBe(true);
  changed.button('Approve')!.onClick!();
  expect(onDecide).not.toHaveBeenCalled();
  changed.button('I reviewed it')!.onClick!();
  (await refresh()).button('Approve')!.onClick!();
  expect(onDecide).toHaveBeenCalledWith(updated, 'approve', undefined);
});

it('preserves a rejected draft on refusal and confirms only after acknowledgement', async () => {
  const onDecide = vi.fn().mockResolvedValueOnce('Please retry').mockResolvedValueOnce(undefined);
  const onStatusNotice = vi.fn();
  const refresh = () => render({ onDecide, onStatusNotice });
  (await refresh()).button('Reject')!.onClick!();
  (await refresh()).field!.onChange!({ target: { value: '  Change recipient  ' } });
  (await refresh()).button('Send rejection')!.onClick!();
  const refused = await refresh();
  expect(refused.has('Please retry')).toBe(true);
  expect(refused.field?.value).toBe('  Change recipient  ');
  expect(onStatusNotice).not.toHaveBeenCalled();
  refused.button('Send rejection')!.onClick!();
  const done = await refresh();
  expect(onDecide).toHaveBeenLastCalledWith(askCard, 'deny', 'Change recipient');
  expect(onStatusNotice).toHaveBeenCalledWith(expect.stringContaining('Rejected.'));
  expect(done.field).toBeUndefined();
  expect(done.has('Please retry')).toBe(false);
});

it.each([
  ['Approve', 'approve'],
  ['Reject', 'deny'],
])('sends an optional escalation note with %s', async (label, decision) => {
  const onDecide = vi.fn();
  const refresh = () => render({ approvals: [escalationCard], onDecide });
  (await refresh()).field!.onChange!({ target: { value: '  Notify the owner  ' } });
  (await refresh()).button(label!)!.onClick!();
  expect(onDecide).toHaveBeenCalledWith(escalationCard, decision, 'Notify the owner');
});

it('distinguishes an empty queue from a failed initial load and offers retry', async () => {
  const onRetry = vi.fn();
  expect((await render({ approvals: [] })).has('Nothing is waiting for your approval.')).toBe(true);
  const failed = await render({ approvals: [], snapshotError: 'timeout', onRetry });
  expect(failed.byId('activity-summary-approval')).toBeUndefined();
  failed.byId('activity-approvals-refresh-error')!.action!.onAction();
  expect(onRetry).toHaveBeenCalledOnce();
});

it('blocks cached decisions offline but keeps them available during a refresh failure', async () => {
  const onRetry = vi.fn();
  const offline = await render({ offline: true, onRetry });
  expect(offline.button('Approve')?.disabled).toBe(true);
  expect(offline.button('Reject')?.disabled).toBe(true);
  offline.button('Retry')!.onClick!();
  const cached = await render({ snapshotError: 'timeout', onRetry, cardErrors: { [askCard.id]: 'Decision refused' } });
  expect(cached.has('Decision refused')).toBe(true);
  expect(cached.button('Approve')?.disabled).toBe(false);
  cached.byId('approval-queue-refresh-error')!.action!.onAction();
  expect(onRetry).toHaveBeenCalledTimes(2);
});

it('shows no decision controls for a view-only request', async () => {
  const view = await render({ approvals: [{ ...askCard, canDecide: false }] });
  expect(view.has('View-only access. You cannot decide this request.')).toBe(true);
  expect(view.button('Approve')).toBeUndefined();
  expect(view.button('Reject')).toBeUndefined();
});

it('dismisses a vanished session without sending a decision and retains the notice', async () => {
  const onDismiss = vi.fn(),
    onDecide = vi.fn();
  const gone = await render({ approvals: [goneCard], onDismiss, onDecide });
  expect(gone.button('Approve')).toBeUndefined();
  gone.button('Dismiss')!.onClick!();
  expect(onDismiss).toHaveBeenCalledWith(goneCard);
  expect(onDecide).not.toHaveBeenCalled();
  expect((await render({ approvals: [] })).has('Dismissed.')).toBe(true);
});

it.each([approvedCard, runningCard, interruptedCard])('does not offer a second decision while $state', async (card) => {
  const view = await render({ approvals: [card] });
  expect(view.byId('activity-approval-' + card.id)).toBeDefined();
  expect(view.button('Approve')).toBeUndefined();
  expect(view.button('Reject')).toBeUndefined();
  if (card.reason) expect(view.has(card.reason)).toBe(true);
});

it('prioritizes pending requests and leaves arrow keys in text inputs alone', async () => {
  const refresh = () => render({ approvals: [approvedCard, askCard] });
  const first = await refresh();
  expect(first.button('Previous request')?.disabled).toBe(true);
  expect(first.has(askCard.title)).toBe(true);
  const focus = vi.fn();
  const arrow = (key: string, editing = false) => ({
    key,
    currentTarget: { contains: () => true, focus },
    target: { closest: () => editing },
  });
  const press = first.byId('activity-approvals')!.onKeyDown!;
  press(arrow('ArrowRight', true));
  press(arrow('Enter'));
  expect(focus).not.toHaveBeenCalled();
  press(arrow('ArrowRight'));
  const last = await refresh();
  expect(last.has(approvedCard.title)).toBe(true);
  expect(last.button('Next request')?.disabled).toBe(true);
  last.byId('activity-approvals')!.onKeyDown!(arrow('ArrowLeft'));
  expect((await refresh()).has(askCard.title)).toBe(true);
  expect(focus).toHaveBeenCalledTimes(2);
});

it('requires private details for a matching owner request on Web', async () => {
  const props = { approvals: [desktopCard], liveSource: desktopSource };
  expect((await render(props)).button('Approve')?.disabled).toBe(true);
  expect((await render(props)).button('Approve')?.disabled).toBe(false);
  expect(
    (await render({ ...props, approvals: [{ ...desktopCard, canInspectEvidence: false }] })).button('Approve')
      ?.disabled,
  ).toBe(true);
});

it('echoes the visible receipt and drops stale details without blocking rejection', async () => {
  const onDecide = vi.fn();
  const props = { approvals: [desktopCard], liveSource: desktopSource, onDecide };
  await render(props);
  const switched = { ...props, liveSource: { ...desktopSource, send: vi.fn() } };
  expect((await render(switched)).button('Approve')?.disabled).toBe(true);
  (await render(switched)).button('Approve')!.onClick!();
  expect(onDecide).toHaveBeenCalledExactlyOnceWith(desktopCard, 'approve', undefined, desktopDetails.liveReviewId);
});
it.each([{ revision: 2 }, { liveReviewId: undefined }, { liveReviewId: ' ' }])(
  'blocks invalid reviews %j but allows rejection',
  async (patch) => {
    const onDecide = vi.fn();
    const liveSource: typeof desktopSource = {
      ...desktopSource,
      replies: {
        subscribe(listener) {
          listener('demo', desktopCard.id, { ...desktopDetails, ...patch });
          return () => {};
        },
      },
    };
    const refresh = () => render({ approvals: [desktopCard], liveSource, onDecide });
    await refresh();
    const view = await refresh();
    expect(view.button('Approve')?.disabled).toBe(true);
    view.button('Approve')!.onClick!();
    view.button('Reject')!.onClick!();
    (await refresh()).button('Send rejection')!.onClick!();
    expect(onDecide).toHaveBeenCalledExactlyOnceWith(desktopCard, 'deny', undefined);
  },
);
