import { describe, expect, it, vi } from 'vitest';

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useCallback: (cb: unknown) => cb,
  useSyncExternalStore: (_subscribe: unknown, snapshot: () => unknown) => snapshot(),
}));

vi.mock('react-native', () => ({ Text: 'Text', View: 'View' }));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: {
    create: (factory: (theme: Record<string, unknown>) => Record<string, unknown>) =>
      factory({
        spacing: (n: number) => n * 4,
        fontFamily: { sans: 'sans', mono: 'mono' },
        fontSize: { sm: 13, base: 15 },
        lineHeight: { sm: 18, base: 22 },
        fontWeight: { medium: '500', semibold: '600' },
        colors: { hi: '#fff', text: '#eee', dim: '#aaa', faint: '#777', green: '#0f0' },
      }),
  },
}));

vi.mock('@agimon-ai/po-web-components', () => ({
  toolTone: () => 'ok',
  MessageItem: ({ children }: { children: (state: { expanded: boolean }) => unknown }) => children({ expanded: false }),
  ...Object.fromEntries(['MessageItemBody', 'MessageItemHeader', 'MessageItemStatus'].map((n) => [n, n])),
}));

vi.mock('@agimon-ai/po-native-components', () => ({
  toolTone: () => 'ok',
  fontOf: (family: unknown) => (typeof family === 'string' ? family : 'sans'),
  MessageItem: ({ children }: { children: (state: { expanded: boolean }) => unknown }) => children({ expanded: false }),
  ...Object.fromEntries(
    ['CodeBlock', 'Dot', 'MessageItemBody', 'MessageItemHeader', 'MessageItemStatus'].map((n) => [n, n]),
  ),
}));

interface Element {
  type: unknown;
  props: {
    [key: string]: unknown;
    children?: unknown;
  };
}

type ToolComponent = (props: Record<string, unknown>) => Element;

const toolDir = new URL('../src/extensions/workspaces/sessions/(frontend)/tool/_lib/', import.meta.url).href;

function walk(node: unknown): Array<Element | string> {
  if (Array.isArray(node)) return node.flatMap(walk);
  if (typeof node === 'string' || typeof node === 'number') return [String(node)];
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as Element;
  if (typeof element.type === 'function') return walk(element.type(element.props));
  return [element, ...walk(element.props.children)];
}

function textOf(node: unknown): string {
  return walk(node)
    .filter((entry) => typeof entry === 'string')
    .join('');
}

const TEN_TASKS = Array.from({ length: 10 }, (_, index) => ({
  id: index + 1,
  subject: index === 0 ? 'Deleted work' : `Task ${index + 1}`,
  status: index === 0 ? 'deleted' : index === 1 ? 'in_progress' : 'pending',
  activeForm: index === 1 ? 'running checks' : undefined,
  blockedBy: index === 1 ? [1] : [],
  delegation: index === 1 ? { agent: 'po-developer', state: 'running' } : undefined,
}));

describe('TaskToolMessage (Web & Native)', () => {
  it('renders "{count} more" only once in collapsed >8-row lists and strikes through deleted rows on web', async () => {
    const mod: { TaskToolMessage: ToolComponent } = await import(/* @vite-ignore */ `${toolDir}TaskToolMessage.tsx`);
    const root = mod.TaskToolMessage({
      toolName: 'task',
      args: { action: 'list', includeDeleted: true },
      output: '',
      running: false,
      isError: false,
      result: { content: [], details: { action: 'list', params: { includeDeleted: true }, tasks: TEN_TASKS } },
    });

    const statuses = walk(root).filter((n): n is Element => typeof n !== 'string' && n.type === 'MessageItemStatus');
    const expandsStatus = statuses.find((s) => s.props.expands === true)!;
    const summaryStatus = statuses.find((s) => s.props['data-testid'] === 'tool-result-task-status')!;
    expect(textOf(expandsStatus)).toBe('2 more');
    expect(textOf(summaryStatus)).toBe('10 tasks');
    expect(textOf(summaryStatus)).not.toContain('more');

    const deletedRow = walk(root).find(
      (n): n is Element =>
        typeof n !== 'string' && n.props['data-testid'] === 'tool-result-task-row' && n.props['data-task-id'] === 1,
    )!;
    const spans = walk(deletedRow).filter((n): n is Element => typeof n !== 'string' && n.type === 'span');
    expect(spans.some((s) => typeof s.props.className === 'string' && s.props.className.includes('line-through'))).toBe(
      true,
    );
  });

  it('deduplicates "{count} more", strikes through deleted rows, and preserves header/row a11y labels on native', async () => {
    const mod: { TaskToolMessage: ToolComponent } = await import(
      /* @vite-ignore */ `${toolDir}TaskToolMessage.native.tsx`
    );
    const root = mod.TaskToolMessage({
      toolName: 'task',
      args: { action: 'list', status: 'pending', includeDeleted: true },
      output: '',
      running: false,
      isError: false,
      result: { content: [], details: { action: 'list', params: { includeDeleted: true }, tasks: TEN_TASKS } },
    });

    const header = walk(root).find((n): n is Element => typeof n !== 'string' && n.type === 'MessageItemHeader')!;
    expect(String(header.props.accessibilityLabel)).toContain('pending');

    const statuses = walk(root).filter((n): n is Element => typeof n !== 'string' && n.type === 'MessageItemStatus');
    expect(textOf(statuses.find((s) => s.props.expands === true))).toBe('2 more');
    expect(textOf(statuses.find((s) => s.props.testID === 'tool-result-task-status'))).toBe('10 tasks');

    const rows = walk(root).filter(
      (n): n is Element => typeof n !== 'string' && n.props.testID === 'tool-result-task-row',
    );
    // Row 0 is deleted -> struck through.
    const deletedTexts = walk(rows[0]).filter((n): n is Element => typeof n !== 'string' && n.type === 'Text');
    expect(
      deletedTexts.some((t) => JSON.stringify(t.props.style ?? '').includes('"textDecorationLine":"line-through"')),
    ).toBe(true);

    // Row 1 has agent, activeForm, and blockedBy -> preserved in accessibilityLabel.
    expect(String(rows[1]?.props.accessibilityLabel)).toContain('po-developer');
    expect(String(rows[1]?.props.accessibilityLabel)).toContain('running checks');
    expect(String(rows[1]?.props.accessibilityLabel)).toContain('#1');
  });
});
