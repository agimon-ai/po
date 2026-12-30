import { describe, expect, it, vi } from 'vitest';

// Hooks run outside a renderer: the filter state reads back as `filter.value`, and its setter is spied.
const locale = vi.hoisted(() => ({ translated: false }));
vi.mock('@agimon-ai/po-core/native', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/native')>()),
  useT: () => (key: string, fallback: string, vars?: Record<string, string | number>) => {
    const translations: Record<string, string> = {
      'session.ui.noOtherSessionRunning': '没有其他正在运行的会话',
      'session.ui.sendToName': '发送到 {name}',
    };
    const copy = locale.translated ? (translations[key] ?? fallback) : fallback;
    return copy.replace(/\{(\w+)\}/g, (match, name: string) => String(vars?.[name] ?? match));
  },
}));
const filter = { value: '', set: vi.fn() };
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => (initial === '' ? [filter.value, filter.set] : [initial, vi.fn()]),
  useMemo: (factory: () => unknown) => factory(),
}));
vi.mock('react-native', () => ({ Text: 'Text', View: 'View' }));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => new Proxy({}, { get: (_target, key) => key }) },
}));
vi.mock('@agimon-ai/po-native-components', () =>
  Object.fromEntries(
    ['Button', 'Dot', 'EmptyState', 'Input', 'ListRow', 'MessageIcon', 'SearchIcon', 'SheetBody']
      .concat(['SheetDescription', 'SheetFooter'])
      .map((name): [string, unknown] => [name, name])
      .concat([['fontOf', () => ({})]]),
  ),
);

interface Element {
  type: unknown;
  props: { title?: string; secondaryAction?: { label: string; onAction: () => void }; children?: unknown };
}
type View = (props: unknown) => Element;

// The root tsconfig leaves frontend sources to tsconfig.native, so the view loads by path.
const panel = new URL(
  '../../src/extensions/workspaces/sessions/(frontend)/fill/_components/SendToSessionPanel.native.tsx',
  import.meta.url,
).href;

function find(node: unknown, type: string): Element | undefined {
  if (Array.isArray(node)) return node.map((child) => find(child, type)).find(Boolean);
  if (node === null || typeof node !== 'object' || !('props' in node)) return undefined;
  const element = node as Element;
  return element.type === type ? element : find(element.props.children, type);
}

const props = (sessions: unknown[]) => ({
  sessions,
  to: undefined,
  busy: false,
  error: '',
  onPick: vi.fn(),
  onSend: vi.fn(),
});
const session = { id: 's1', name: 'Docs', detail: 'idle', state: 'idle' };

describe('send to session view', () => {
  it('translates empty state and interpolates the send target without changing session data', async () => {
    const { SendToSessionView }: { SendToSessionView: View } = await import(/* @vite-ignore */ panel);
    locale.translated = true;
    try {
      expect(find(SendToSessionView(props([])), 'EmptyState')?.props.title).toBe('没有其他正在运行的会话');
      const view = SendToSessionView({ ...props([session]), to: session.id });
      expect(find(view, 'Button')?.props.children).toBe('发送到 Docs');
      expect(session.name).toBe('Docs');
    } finally {
      locale.translated = false;
    }
  });

  it('offers Clear filter when the filter hides every session, and clearing empties it', async () => {
    const { SendToSessionView }: { SendToSessionView: View } = await import(/* @vite-ignore */ panel);
    filter.value = 'zzz';
    const empty = find(SendToSessionView(props([session])), 'EmptyState');
    expect(empty?.props.title).toBe('Nothing matches that filter');
    expect(empty?.props.secondaryAction?.label).toBe('Clear filter');
    empty?.props.secondaryAction?.onAction();
    expect(filter.set).toHaveBeenCalledWith('');

    filter.value = 'doc';
    expect(find(SendToSessionView(props([session])), 'EmptyState')).toBeUndefined();
  });
});
