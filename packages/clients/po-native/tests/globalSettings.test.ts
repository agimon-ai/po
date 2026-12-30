import type { ReactElement } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  cursor: 0,
  values: [] as unknown[],
  effects: [] as { deps?: readonly unknown[]; cleanup?: () => void }[],
  pending: [] as (() => void)[],
  request: vi.fn(),
  put: vi.fn(),
  grant: vi.fn(),
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const index = fake.cursor++;
    if (!(index in fake.values)) fake.values[index] = initial;
    return [
      fake.values[index],
      (value: unknown) => {
        fake.values[index] = value;
      },
    ];
  },
  useRef: (initial: unknown) => {
    const index = fake.cursor++;
    return fake.values[index] ?? (fake.values[index] = { current: initial });
  },
  useCallback: (callback: unknown, deps: readonly unknown[]) => {
    const index = fake.cursor++;
    const previous = fake.values[index] as { callback: unknown; deps: readonly unknown[] } | undefined;
    if (!previous || deps.some((value, i) => value !== previous.deps[i])) fake.values[index] = { callback, deps };
    return (fake.values[index] as { callback: unknown }).callback;
  },
  useEffect: (run: () => void | (() => void), deps: readonly unknown[]) => {
    const index = fake.cursor++;
    const previous = fake.effects[index];
    if (!previous || deps.some((value, i) => value !== previous.deps?.[i])) {
      previous?.cleanup?.();
      fake.effects[index] = { deps };
      fake.pending.push(() => {
        fake.effects[index].cleanup = run() || undefined;
      });
    }
  },
}));
vi.mock('@react-navigation/native', async () => {
  const { useEffect } = await import('react');
  return { useFocusEffect: (run: () => () => void) => useEffect(run, [run]) };
});
vi.mock('@agimon-ai/po-native-components', () => ({ Select: 'select' }));
vi.mock('../src/screens/SettingsScreen', () => ({
  CardBody: 'card-body',
  GlobalSettingsView: 'editor',
  Group: 'group',
  Row: 'row',
}));
const auth = {
  issuer: 'https://issuer.example',
  session: async () => ({ id: 'person' }),
  request: fake.request,
  put: fake.put,
};
vi.mock('../src/services/accountClient', () => ({
  selectedIdentityIssuer: async () => 'https://issuer.example',
  createAccountClient: async () => auth,
  grantGlobalSettings: fake.grant,
}));
import { GlobalSettings } from '../src/screens/GlobalSettings';

type Element = ReactElement<{ children?: unknown; [key: string]: unknown }>;
function find(element: unknown, type: string): Element | undefined {
  if (Array.isArray(element)) return element.map((item) => find(item, type)).find(Boolean);
  if (!element || typeof element !== 'object' || !('props' in element)) return undefined;
  const node = element as Element;
  return node.type === type ? node : find(node.props.children, type);
}
function render() {
  fake.cursor = 0;
  const tree = GlobalSettings();
  fake.pending.splice(0).forEach((run) => run());
  return tree;
}
async function settle() {
  let tree = render();
  for (let i = 0; i < 10; i++) {
    await Promise.resolve();
    tree = render();
  }
  return tree;
}
beforeEach(() => {
  fake.effects.forEach((effect) => effect.cleanup?.());
  fake.cursor = 0;
  fake.values = [];
  fake.effects = [];
  fake.pending = [];
  fake.request
    .mockReset()
    .mockImplementation(async (path: string) =>
      path === '/organization/list' ? [{ id: 'team', name: 'Personal' }] : { yaml: 'native: {}', hash: 'old-hash' },
    );
  fake.put.mockReset().mockResolvedValue({ hash: 'new-hash' });
  fake.grant.mockReset().mockResolvedValue(undefined);
});
it('loads from the issuer and saves portable YAML with the last observed hash', async () => {
  let editor = find(await settle(), 'editor')!;
  expect(fake.request).toHaveBeenCalledWith('/api/account/settings?org=team');
  (editor.props.onChange as (value: string) => void)('voice:\n  language: en');
  editor = find(render(), 'editor')!;
  (editor.props.onSave as () => void)();
  await settle();
  expect(fake.put).toHaveBeenCalledWith(
    '/api/account/settings?org=team&expectedHash=old-hash',
    'voice:\n  language: en',
  );
  (find(render(), 'editor')!.props.onSave as () => void)();
  await settle();
  expect(fake.put).toHaveBeenLastCalledWith(
    '/api/account/settings?org=team&expectedHash=new-hash',
    'voice:\n  language: en',
  );
});
it('refuses machine-local keys before sending a write', async () => {
  const editor = find(await settle(), 'editor')!;
  (editor.props.onChange as (value: string) => void)('modes:\n  planning:\n    plansDirectory: /local');
  (find(render(), 'editor')!.props.onSave as () => void)();
  expect(fake.put).not.toHaveBeenCalled();
  expect(find(render(), 'editor')!.props.error).toContain('modes.planning.plansDirectory');
});
it('keeps the draft and observed hash after a conflicting save', async () => {
  const editor = find(await settle(), 'editor')!;
  fake.put.mockRejectedValueOnce(new Error('Settings changed'));
  (editor.props.onChange as (value: string) => void)('native: { theme: dark }');
  (find(render(), 'editor')!.props.onSave as () => void)();
  const current = find(await settle(), 'editor')!;
  expect(current.props.yaml).toBe('native: { theme: dark }');
  expect(current.props.error).toBe('Settings changed');
});

it('keeps a successful save and shows a gentle notice if host permission delivery fails', async () => {
  fake.grant.mockRejectedValueOnce(new Error('Host offline'));
  const editor = find(await settle(), 'editor')!;
  (editor.props.onSave as () => void)();
  const current = find(await settle(), 'editor')!;
  expect(fake.grant).toHaveBeenCalledWith('https://issuer.example', 'team');
  expect(current.props.error).toBeUndefined();
  expect(current.props.notice).toContain('Global settings are saved.');
  (current.props.onSave as () => void)();
  await settle();
  expect(fake.put).toHaveBeenLastCalledWith('/api/account/settings?org=team&expectedHash=new-hash', 'native: {}');
});
