import { isValidElement, type ReactElement, type ReactNode } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({ values: [] as unknown[], index: 0 }));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
  useCallback: (fn: unknown) => fn,
  useState: (initial: unknown) => {
    const at = state.index++;
    if (!(at in state.values)) state.values[at] = initial;
    return [
      state.values[at],
      (next: unknown) => {
        state.values[at] = next;
      },
    ];
  },
}));
vi.mock('react-native', () => ({ Text: 'Text', View: 'View' }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () => ({
  Button: 'Button',
  fontOf: () => '',
  ListRow: 'ListRow',
  Sheet: 'Sheet',
  SheetContent: 'SheetContent',
  SheetHeader: 'SheetHeader',
  SheetTitle: 'SheetTitle',
  SheetBody: 'SheetBody',
}));

const { MessageActionsSheet, messageActionsTitle } = await import('../src/components/MessageActionsSheet');
type Props = Parameters<typeof MessageActionsSheet>[0];

beforeEach(() => {
  state.values = [];
});

function render(props: Props): ReactElement {
  state.index = 0;
  return MessageActionsSheet(props);
}

/** Every element of the given type in the tree, depth first. */
function find(node: ReactNode, type: string): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap((child) => find(child, type));
  if (!isValidElement<{ children?: ReactNode }>(node)) return [];
  const own = node.type === type ? [node as ReactElement<Record<string, unknown>>] : [];
  return [...own, ...find(node.props.children, type)];
}
const titles = (tree: ReactNode) => find(tree, 'ListRow').map((row) => row.props.title);
const t = (_key: string, fallback: string, values?: Readonly<Record<string, string | number>>) =>
  fallback.replace(/\{(\w+)\}/g, (_, name: string) => String(values?.[name] ?? ''));

describe('MessageActionsSheet', () => {
  it('closes, then runs the picked plugin action on the long-pressed message', () => {
    const run = vi.fn();
    const onClose = vi.fn();
    const tree = render({
      sessionId: 's1',
      message: { id: 'm1', text: 'Review this change', role: 'user' },
      actions: [{ pluginId: 'prompts', id: 'save', label: 'Save as prompt', run }],
      onClose,
    });
    const [row] = find(tree, 'ListRow');
    (row!.props.onPress as () => void)();
    expect(onClose).toHaveBeenCalledOnce();
    expect(run).toHaveBeenCalledWith({ sessionId: 's1', messageId: 'm1', text: 'Review this change' });
  });

  it('offers Quote, Copy and Rewind on an assistant reply, without plugin actions, under a preview', () => {
    const onQuote = vi.fn();
    const onCopy = vi.fn();
    const tree = render({
      sessionId: 's1',
      message: { id: 'a1', text: 'Done.', role: 'assistant', authorName: 'Bea' },
      actions: [{ pluginId: 'prompts', id: 'save', label: 'Save as prompt', run: vi.fn() }],
      onClose: vi.fn(),
      onQuote,
      onCopy,
      rewind: { available: true, run: vi.fn() },
    });
    expect(titles(tree)).toEqual(['Quote', 'Copy', 'Rewind to here']);
    expect(find(tree, 'Text')[0]?.props).toMatchObject({ numberOfLines: 2, children: 'Done.' });
    const [quote, copy] = find(tree, 'ListRow');
    (quote!.props.onPress as () => void)();
    (copy!.props.onPress as () => void)();
    expect(onQuote).toHaveBeenCalledWith('Done.');
    expect(onCopy).toHaveBeenCalledWith('Done.');
  });

  it('disables Rewind with its reason, and confirms before rewinding through the acknowledged call', async () => {
    const base = { sessionId: 's1', message: { id: 'm1', text: 'Hi', role: 'user' as const }, actions: [] };
    const blocked = render({ ...base, onClose: vi.fn(), rewind: { available: false, reason: 'Wait', run: vi.fn() } });
    expect(find(blocked, 'ListRow')[0]?.props).toMatchObject({ disabled: true, description: 'Wait' });

    const run = vi.fn(async () => true);
    const onClose = vi.fn();
    const first = render({ ...base, onClose, rewind: { available: true, run } });
    (find(first, 'ListRow')[0]!.props.onPress as () => void)();
    const confirm = render({ ...base, onClose, rewind: { available: true, run } });
    expect(find(confirm, 'ListRow')).toHaveLength(0);
    const [, rewind] = find(confirm, 'Button');
    (rewind!.props.onPress as () => void)();
    await Promise.resolve();
    await Promise.resolve();
    expect(run).toHaveBeenCalledWith('m1');
    expect(onClose).toHaveBeenCalledOnce();
  });

  it('titles the sheet by whose message it is', () => {
    expect(messageActionsTitle({ id: 'm', text: '', role: 'user' }, t)).toBe('Your message');
    expect(messageActionsTitle({ id: 'm', text: '', role: 'user', authorName: 'Ada' }, t)).toBe('Message from Ada');
    expect(messageActionsTitle({ id: 'm', text: '', role: 'assistant' }, t)).toBe('Reply from Po');
    expect(messageActionsTitle(undefined, t)).toBe('Message actions');
  });
});
