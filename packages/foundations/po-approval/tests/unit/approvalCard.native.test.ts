import { beforeEach, expect, it, vi } from 'vitest';

import {
  desktopCard,
  desktopSource,
  askCard,
  escalationCard,
  goneCard,
  humanCard,
  mcpDeleteCard,
  reportCard,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/approvalFixtures';
import type { ApprovalCardWire } from '../../src/types/approvalActivity';

// Drive the real cards with React's state replaced by a slot store, as the other native tests do.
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
vi.mock('@agimon-ai/po-core/native', () => ({
  useT: () => (_key: string, text: string, vars?: Record<string, string | number>) =>
    text.replace(/\{(\w+)\}/gu, (_match, name: string) => String(vars?.[name] ?? '')),
}));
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
      'EmptyState',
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

type Node = { type: unknown; props: Record<string, unknown> };
function nodes(value: unknown): Node[] {
  if (Array.isArray(value)) return value.flatMap(nodes);
  if (!value || typeof value !== 'object' || !('props' in value)) return [];
  const node = value as Node;
  if (typeof node.type === 'function') return nodes((node.type as (props: unknown) => unknown)(node.props));
  return [node, ...nodes(node.props.children)];
}
const text = (node: Node) => [node.props.children].flat().filter((part) => typeof part === 'string');

const decide = vi.fn();
const dismiss = vi.fn();
beforeEach(() => {
  state.length = 0;
  decide.mockReset();
  dismiss.mockReset();
});

const module = () =>
  import('../../src/extensions/workspaces/sessions/(frontend)/_components/ApprovalActivitySection.native');
async function mount(component: 'ApprovalActivitySection' | 'ApprovalCard', props: Record<string, unknown>) {
  const loaded = await module();
  return (changes: Record<string, unknown> = {}) => {
    index = 0;
    const view = nodes(
      (loaded[component] as (props: unknown) => unknown)({
        onDecide: decide,
        onDismiss: dismiss,
        ...props,
        ...changes,
      }),
    );
    const find = (label: string) =>
      view.find(
        (node) => node.props.onPress && (node.props.accessibilityLabel === label || text(node).includes(label)),
      );
    return {
      view,
      shows: (label: string) => view.some((node) => text(node).includes(label)),
      byTestId: (id: string) => view.find((node) => node.props.testID === id)?.props,
      button: (label: string) => find(label)?.props,
      press: (label: string) => (find(label)!.props.onPress as () => void)(),
      type: (value: string) =>
        (view.find((node) => node.type === 'Textarea')!.props.onChangeText as (value: string) => void)(value),
    };
  };
}
const settle = () => new Promise((resolve) => setTimeout(resolve, 0));
const handoff = (feedback = '') => ({
  transient: false,
  pause: vi.fn(),
  busy: () => false,
  transfer: vi.fn(),
  feedback: () => feedback,
  setFeedback: vi.fn(),
});

const planCard: ApprovalCardWire = {
  ...askCard,
  id: 'plan',
  operation: { kind: 'tool', name: 'complete_plan' },
  content: '## Steps\n\n1. Read the plan\n\n<!-- hidden note -->',
};

it('shows a plan as a formatted document, warns about hidden HTML and offers the exact source', async () => {
  const pause = handoff();
  const render = await mount('ApprovalCard', { card: planCard, handoff: pause });
  const warning = 'This plan contains HTML that may not show here. View the source to see it.';
  const formatted = render();
  expect(formatted.view.find((node) => node.type === 'Markdown')?.props).toEqual({
    text: planCard.content,
    initialPage: Infinity,
  });
  expect(formatted.shows(warning)).toBe(true);
  formatted.press('View source');
  const source = render();
  expect(source.view.some((node) => node.type === 'Markdown')).toBe(false);
  expect(source.shows(planCard.content!)).toBe(true);
  expect(source.shows(warning)).toBe(false);
  source.press('View formatted');
  expect(render().view.some((node) => node.type === 'Markdown')).toBe(true);
  expect(render({ card: { ...planCard, content: '## Steps' } }).shows(warning)).toBe(false);
  // An open plan stops the request from moving away.
  (formatted.view.find((node) => node.type === 'Sheet')!.props.onOpenChange as (open: boolean) => void)(true);
  expect(pause.pause).toHaveBeenCalledWith('evidence', true);
});

it('says what an approved plan is doing, without any answer to give', async () => {
  const running = { ...planCard, state: 'running' as const };
  const render = await mount('ApprovalActivitySection', { approvals: [running] });
  expect(render().shows('Po will start implementing the plan automatically. No action needed.')).toBe(true);
  expect(render().shows('1 of 1')).toBe(true);
  expect(render().button('Approve')).toBeUndefined();
  expect(render({ approvals: [{ ...askCard, state: 'running' }] }).shows('Po is running this approved call.')).toBe(
    true,
  );
});

it('moves between requests and stops at both ends', async () => {
  const render = await mount('ApprovalActivitySection', { approvals: [askCard, humanCard] });
  expect(render().button('Previous request')?.disabled).toBe(true);
  expect(render().shows('1 of 2 waiting here')).toBe(true);
  render().press('Previous request');
  expect(render().shows('1 of 2 waiting here')).toBe(true);
  render().press('Next request');
  const last = render();
  expect(last.shows('2 of 2 waiting here')).toBe(true);
  expect(last.button('Next request')?.disabled).toBe(true);
  const group = last.view.find((node) => node.type === 'DropdownMenuRadioGroup')!.props;
  (group.onValueChange as (key: string) => void)(askCard.id);
  expect(render().shows('1 of 2 waiting here')).toBe(true);
});

it('tells an empty queue from one that could not load', async () => {
  const retry = vi.fn();
  const render = await mount('ApprovalActivitySection', { approvals: [] });
  expect(render().shows('Nothing is waiting for your approval.')).toBe(true);
  const failed = render({ snapshotError: 'lost', onRetry: retry });
  expect(failed.shows('Nothing is waiting for your approval.')).toBe(false);
  const error = failed.byTestId('activity-approvals-refresh-error')!;
  expect(error.description).toBeUndefined();
  (error.action as { onAction: () => void }).onAction();
  expect(retry).toHaveBeenCalledOnce();
  expect(render({ offline: true }).byTestId('activity-approvals-refresh-error')).toMatchObject({
    description: 'Reconnect to try again.',
    action: undefined,
  });
});

it('keeps cached requests readable but undecidable while offline, and says when a refresh failed', async () => {
  const retry = vi.fn();
  const render = await mount('ApprovalActivitySection', { approvals: [askCard], onRetry: retry });
  const offline = render({ offline: true });
  expect(offline.byTestId('approval-queue-offline')).toBeDefined();
  expect(offline.button('Approve')?.disabled).toBe(true);
  offline.press('Approve');
  expect(decide).not.toHaveBeenCalled();
  offline.press('Retry');
  const stale = render({ snapshotError: 'lost', error: 'Computer unreachable' });
  expect(stale.byTestId('approval-queue-refresh-error')).toBeDefined();
  expect(stale.shows('Computer unreachable')).toBe(true);
  stale.press('Retry');
  expect(retry).toHaveBeenCalledTimes(2);
});

it('sends the note with an escalation answer, and keeps the card with its reason when refused', async () => {
  const render = await mount('ApprovalCard', { card: escalationCard, onDecided: vi.fn() });
  render().type('  Rotate after 18:00  ');
  decide.mockResolvedValueOnce('This request already changed.');
  render().press('Approve');
  // A second tap while the first is on its way sends nothing.
  render().press('Reject');
  await settle();
  expect(decide).toHaveBeenCalledExactlyOnceWith(escalationCard, 'approve', 'Rotate after 18:00');
  expect(render().shows('This request already changed.')).toBe(true);
  decide.mockRejectedValueOnce(new Error('Connection lost'));
  render().press('Reject');
  await settle();
  expect(decide).toHaveBeenLastCalledWith(escalationCard, 'deny', 'Rotate after 18:00');
  expect(render().view.some((node) => node.props.accessibilityRole === 'alert')).toBe(true);
});

it('reports what was decided once the answer is saved', async () => {
  const notice = vi.fn();
  decide.mockResolvedValue(undefined);
  const render = await mount('ApprovalActivitySection', { approvals: [askCard], onStatusNotice: notice });
  render().press('Approve');
  await settle();
  expect(decide).toHaveBeenCalledExactlyOnceWith(askCard, 'approve', undefined);
  expect(notice).toHaveBeenCalledOnce();
  expect(render().shows(notice.mock.calls[0]![0])).toBe(true);
  expect(render({ approvals: [] }).byTestId('approval-last-outcome')?.children).toBe(notice.mock.calls[0]![0]);
});

it('opens the report and each pinned file, and pauses the request while one is open', async () => {
  const pause = handoff();
  const renderReport = vi.fn(() => null);
  const renderEvidence = vi.fn(() => null);
  const render = await mount('ApprovalCard', { card: reportCard, handoff: pause, renderReport, renderEvidence });
  (render().byTestId('approval-open-report')!.onPress as () => void)();
  render();
  expect(pause.pause).toHaveBeenLastCalledWith('evidence', true);
  (renderReport.mock.lastCall as unknown as [{ onClose: () => void }])[0].onClose();
  expect(pause.pause).toHaveBeenLastCalledWith('evidence', false);
  (render().byTestId('approval-artifact-chip-1')!.onPress as () => void)();
  render();
  const [opened] = renderEvidence.mock.lastCall as unknown as [{ path: string; onClose: () => void }];
  expect(opened.path).toBe(reportCard.artifacts![1]!.path);
  opened.onClose();
  renderEvidence.mockClear();
  render();
  expect(renderEvidence).not.toHaveBeenCalled();
});

it('says a file without a saved snapshot is unavailable instead of showing another one', async () => {
  const renderArtifact = vi.fn(() => null);
  const render = await mount('ApprovalCard', { card: { ...reportCard, pinnedArtifacts: [] }, renderArtifact });
  (render().byTestId('approval-artifact-chip-0')!.onPress as () => void)();
  expect(render().shows('This artifact is unavailable.')).toBe(true);
  expect(renderArtifact).not.toHaveBeenCalled();
  const sheet = render().view.find((node) => node.type === 'Sheet')!.props;
  expect(sheet.open).toBe(true);
  (sheet.onOpenChange as (open: boolean) => void)(false);
  expect(render().view.find((node) => node.type === 'Sheet')!.props.open).toBe(false);
});

it('hides restricted details and offers no answer to someone who cannot decide', async () => {
  const card = { ...askCard, canDecide: false, canInspectEvidence: false };
  const render = await mount('ApprovalCard', { card });
  expect(render().shows('Request details are restricted.')).toBe(true);
  expect(render().shows('View-only access. You cannot decide this request.')).toBe(true);
  expect(render().button('Approve')).toBeUndefined();
  expect(
    render({ card: { ...card, eligibleAuthority: 'owner' } }).shows(
      'Only owners and admins can see the details and decide.',
    ),
  ).toBe(true);
});

it('names where a Home request came from and opens that session', async () => {
  const open = vi.fn();
  const render = await mount('ApprovalCard', { card: askCard, origin: 'Release · po-app', onOpenSession: open });
  expect(render().shows('From Release · po-app')).toBe(true);
  render().press(`Open the session for ${askCard.title}`);
  expect(open).toHaveBeenCalledOnce();
  const mcp = render({ card: mcpDeleteCard, origin: undefined, onOpenSession: undefined });
  expect(mcp.shows(mcpDeleteCard.title)).toBe(true);
  expect(mcp.shows(mcpDeleteCard.summary)).toBe(true);
});

it('lets a request whose session is gone only be dismissed', async () => {
  const notice = vi.fn();
  const render = await mount('ApprovalActivitySection', { approvals: [goneCard], onStatusNotice: notice });
  expect(render().shows('Nothing will run. Dismiss this request to clear it.')).toBe(true);
  expect(render().button('Approve')).toBeUndefined();
  render().press('Dismiss');
  expect(dismiss).toHaveBeenCalledExactlyOnceWith(goneCard);
  expect(notice).toHaveBeenCalledExactlyOnceWith('Dismissed.');
});

it('keeps the request for later from the composer without answering it', async () => {
  const later = { ...handoff(), transient: true };
  const render = await mount('ApprovalActivitySection', { approvals: [askCard], handoff: later });
  expect(render().byTestId('composer-approval')).toBeDefined();
  expect(render().button('Next request')).toBeUndefined();
  render().press('Later');
  expect(later.transfer).toHaveBeenCalledExactlyOnceWith(askCard);
  expect(decide).not.toHaveBeenCalled();
});

it('blocks approval and the handler until private owner content is rendered literally', async () => {
  const render = await mount('ApprovalCard', { card: desktopCard });
  const blocked = render();
  expect(blocked.button('Approve')?.disabled).toBe(true);
  blocked.press('Approve');
  expect(decide).not.toHaveBeenCalled();
  const source = { liveSource: desktopSource };
  render(source);
  const visible = render(source);
  const details = (view: typeof visible) => view.view.flatMap(text).join(' ');
  expect(details(visible)).toContain('Draft <body>');
  expect(details(visible)).toContain('Review **May** totals');
  expect(visible.button('Approve')?.disabled).toBe(false);
  expect(details(render({ ...source, card: { ...desktopCard, revision: 2 } }))).not.toContain('Draft <body>');
});

it('echoes only the visible phone receipt and invalidates a refused approval', async () => {
  const render = await mount('ApprovalCard', { card: desktopCard, liveSource: desktopSource });
  render();
  decide.mockResolvedValueOnce('Review again');
  render().press('Approve');
  await settle();
  expect(decide).toHaveBeenCalledExactlyOnceWith(desktopCard, 'approve', undefined, 'review-demo');
  const refused = render();
  expect(refused.button('Approve')?.disabled).toBe(true);
  expect(refused.button('Reject')?.disabled).not.toBe(true);
});
