import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type {} from '../src/types/unistyles';

const hooks = vi.hoisted(() => ({
  active: true,
  cursor: 0,
  values: [] as unknown[],
  effects: [] as { deps: readonly unknown[]; cleanup?: () => void }[],
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useSyncExternalStore: (_subscribe: unknown, get: () => unknown) => get(),
  useCallback: (fn: unknown) => fn,
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!(index in hooks.values)) hooks.values[index] = initial;
    return [
      hooks.values[index],
      (next: unknown) => {
        hooks.values[index] = typeof next === 'function' ? next(hooks.values[index]) : next;
      },
    ];
  },
  useEffect: (run: () => void | (() => void), deps: readonly unknown[]) => {
    const index = hooks.cursor++;
    const previous = hooks.effects[index];
    if (!previous || deps.some((value, i) => value !== previous.deps[i])) {
      previous?.cleanup?.();
      hooks.effects[index] = { deps, cleanup: run() || undefined };
    }
  },
}));
vi.mock('@agimon-ai/po-native-components/surfaceActivity', () => ({ useSurfaceActivity: () => hooks.active }));
vi.mock('react-native', () => ({ Pressable: 'Pressable', Text: 'Text', View: 'View' }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () => ({
  Button: 'Button',
  CheckIcon: 'CheckIcon',
  EditIcon: 'EditIcon',
  FolderIcon: 'FolderIcon',
  fontOf: () => '',
  Input: 'Input',
  Label: 'Label',
  ListRow: 'ListRow',
  PlusIcon: 'PlusIcon',
  Sheet: 'Sheet',
  SheetBody: 'SheetBody',
  SheetContent: 'SheetContent',
  SheetHeader: 'SheetHeader',
  SheetTitle: 'SheetTitle',
  TrashIcon: 'TrashIcon',
  Spinner: 'Spinner',
  Textarea: 'Textarea',
}));

import { AddWorkspaceSheet, AddWorkspaceView, type AddWorkspaceActions } from '../src/components/SessionMenus';

type ViewProps = Parameters<typeof AddWorkspaceView>[0];
const close = vi.fn();
let actions: AddWorkspaceActions;
function render(): ViewProps {
  hooks.cursor = 0;
  return (AddWorkspaceSheet({ open: true, actions, onClose: close }) as ReactElement<ViewProps>).props;
}
async function discover() {
  await vi.advanceTimersByTimeAsync(120);
  return render();
}
beforeEach(() => {
  vi.useFakeTimers();
  hooks.active = true;
  hooks.values = [];
  hooks.effects = [];
  hooks.cursor = 0;
  close.mockClear();
  actions = {
    addWorkspace: vi.fn(async () => undefined),
    searchDirectories: vi.fn(async () => []),
    listDirectory: vi.fn(async () => ({ path: '/', directories: [] })),
    discoverWorkspaces: vi.fn(async () => ({
      root: '/resolved',
      declarations: [
        { name: 'Build', instructions: 'Keep small.' },
        { name: 'Review' },
        { name: 'Plan', workspaceId: 'plan' },
      ],
    })),
    addDeclaredWorkspaces: vi.fn(async () => ({ results: [] })),
  };
});
afterEach(() => {
  hooks.effects.forEach((effect) => effect?.cleanup?.());
  vi.useRealTimers();
});

describe('native workspace sheet controller', () => {
  it('cancels both folder lookups on blur and resumes only the latest path', async () => {
    render().onPathChange('/old');
    render();
    hooks.active = false;
    render().onPathChange('/new');
    render();
    await discover();
    expect(actions.searchDirectories).not.toHaveBeenCalled();
    expect(actions.discoverWorkspaces).not.toHaveBeenCalled();
    hooks.active = true;
    render();
    await discover();
    expect(actions.searchDirectories).toHaveBeenCalledExactlyOnceWith('/new');
    expect(actions.discoverWorkspaces).toHaveBeenCalledExactlyOnceWith('/new');
  });
  it('fences stale discovery, blocks while loading, and retries the same folder after an error', async () => {
    let resolveOld!: (value: { error: string }) => void;
    vi.mocked(actions.discoverWorkspaces!).mockImplementationOnce(
      () =>
        new Promise((resolve) => {
          resolveOld = resolve;
        }),
    );
    render().onPathChange('/old');
    expect(render().canSubmit).toBe(false);
    await discover();
    render().onPathChange('/new');
    render();
    resolveOld({ error: 'Stale error' });
    await Promise.resolve();
    expect(render().error).toBe('');
    expect((await discover()).rows.map(({ name }) => name)).toEqual(['Build', 'Review', 'Plan']);
    vi.mocked(actions.discoverWorkspaces!).mockResolvedValueOnce({ error: 'Invalid config.' });
    render().onPathChange('/broken');
    render();
    const failed = await discover();
    expect(failed.error).toBe('Invalid config.');
    expect(failed.manual).toBe(false);
    expect(failed.canSubmit).toBe(false);
    failed.onPathChange('/broken');
    render();
    expect((await discover()).rows).toHaveLength(3);
  });

  it('submits only checked new rows at the resolved root, retaining checked failures for retry', async () => {
    render().onPathChange('/repo');
    render();
    let view = await discover();
    expect(view.rows.every((row) => row.checked)).toBe(true);
    view.onToggle('Review');
    view = render();
    vi.mocked(actions.addDeclaredWorkspaces!).mockResolvedValueOnce({
      results: [{ name: 'Build', error: 'Try later.' }],
    });
    view.onSubmit();
    await Promise.resolve();
    view = render();
    expect(actions.addDeclaredWorkspaces).toHaveBeenLastCalledWith({ path: '/resolved', names: ['Build'] });
    expect(view.rows[0]).toMatchObject({ name: 'Build', checked: true, error: 'Try later.' });
    expect(close).not.toHaveBeenCalled();
    vi.mocked(actions.addDeclaredWorkspaces!).mockResolvedValueOnce({
      results: [{ name: 'Build', workspaceId: 'build' }],
    });
    view.onSubmit();
    await Promise.resolve();
    expect(close).toHaveBeenCalledOnce();
  });

  it('marks successes Added without closing on partial failure, and retries failures only', async () => {
    render().onPathChange('/repo');
    render();
    let view = await discover();
    vi.mocked(actions.addDeclaredWorkspaces!).mockResolvedValueOnce({
      results: [
        { name: 'Build', workspaceId: 'build' },
        { name: 'Review', error: 'Try again.' },
      ],
    });
    view.onSubmit();
    await Promise.resolve();
    view = render();
    expect(close).not.toHaveBeenCalled();
    expect(view.rows[0]).toMatchObject({ checked: true, workspaceId: 'build' });
    expect(view.rows[1]).toMatchObject({ checked: true, error: 'Try again.' });
    view.onToggle('Build');
    view = render();
    expect(view.rows[0]?.checked).toBe(true);
    vi.mocked(actions.addDeclaredWorkspaces!).mockResolvedValueOnce({
      results: [{ name: 'Review', workspaceId: 'review' }],
    });
    view.onSubmit();
    await Promise.resolve();
    expect(actions.addDeclaredWorkspaces).toHaveBeenLastCalledWith({ path: '/resolved', names: ['Review'] });
    expect(close).toHaveBeenCalledOnce();
  });

  it('falls back for unsupported discovery, forwards manual instructions, and supports an older provider', async () => {
    vi.mocked(actions.discoverWorkspaces!).mockResolvedValue({ unsupported: true });
    render().onPathChange('/repo');
    render();
    let view = await discover();
    expect(view.manual).toBe(true);
    view.onInstructionsChange('Keep changes small.');
    view = render();
    view.onSubmit();
    await Promise.resolve();
    expect(actions.addWorkspace).toHaveBeenCalledWith({
      name: 'repo',
      path: '/repo',
      instructions: 'Keep changes small.',
    });
    delete actions.addDeclaredWorkspaces;
    render().onPathChange('/legacy');
    view = render();
    expect(view.discovering).toBe(false);
    expect(view.canSubmit).toBe(true);
    view.onSubmit();
    await Promise.resolve();
    expect(actions.addWorkspace).toHaveBeenLastCalledWith({ name: 'legacy', path: '/legacy' });
  });
});

it('exposes checkbox role and state on a Pressable wrapping a noninteractive ListRow', () => {
  const tree = AddWorkspaceView({ ...render(), rows: [{ name: 'Build', checked: true, workspaceId: 'build' }] });
  const walk = (node: unknown): ReactElement<Record<string, unknown>>[] => {
    if (Array.isArray(node)) return node.flatMap(walk);
    if (!node || typeof node !== 'object' || !('props' in node)) return [];
    const element = node as ReactElement<Record<string, unknown>>;
    return [element, ...walk(element.props.children)];
  };
  const checkbox = walk(tree).find((element) => element.props.accessibilityRole === 'checkbox')!;
  expect(checkbox.props.accessibilityState).toEqual({ checked: true, disabled: true });
  expect(checkbox.props.disabled).toBe(true);
  expect((checkbox.props.children as ReactElement<Record<string, unknown>>).props.onPress).toBeUndefined();
});
