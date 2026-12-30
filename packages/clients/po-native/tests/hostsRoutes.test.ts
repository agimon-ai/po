import type { ReactElement } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const fake = vi.hoisted(() => ({
  cursor: 0,
  focused: true,
  preventRemove: vi.fn(),
  values: [] as unknown[],
  effects: [] as Array<{ deps?: readonly unknown[]; cleanup?: () => void }>,
  pending: [] as Array<() => void>,
  account: undefined as { issuer: string; subject: string; trust?: string } | undefined,
  sessionId: 'person' as string | undefined,
  rosters: vi.fn(async (_get: (path: string) => Promise<unknown>) => [] as unknown[]),
  consume: vi.fn(
    async (_rosters: unknown, _hosts: readonly { id: string }[], _purge: (id: string) => Promise<void>) => {},
  ),
  prepare: vi.fn(),
  accept: vi.fn(),
  discard: vi.fn(),
  links: vi.fn(),
  unlink: vi.fn(),
  done: vi.fn(),
  forget: vi.fn(),
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const index = fake.cursor++;
    if (!(index in fake.values)) fake.values[index] = typeof initial === 'function' ? initial() : initial;
    return [
      fake.values[index],
      (next: unknown) => {
        fake.values[index] = typeof next === 'function' ? next(fake.values[index]) : next;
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
  useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => {
    const index = fake.cursor++;
    const previous = fake.effects[index];
    if (!previous || !deps || deps.some((value, i) => value !== previous.deps?.[i])) {
      previous?.cleanup?.();
      fake.effects[index] = { deps };
      fake.pending.push(() => {
        fake.effects[index].cleanup = run() || undefined;
      });
    }
  },
}));
// The real focus hook memoizes this callback. These route tests exercise the focused lifetime.
vi.mock('@react-navigation/native', async () => {
  const { useEffect } = await import('react');
  return {
    usePreventRemove: fake.preventRemove,
    useIsFocused: () => fake.focused,
    useFocusEffect: (run: () => () => void) => useEffect(run, [run]),
  };
});
vi.mock('react-native', () => ({
  ScrollView: 'scroll',
  Text: 'text',
  AppState: { addEventListener: () => ({ remove: vi.fn() }) },
}));
vi.mock('react-native-keyboard-controller', () => ({ KeyboardAwareScrollView: 'keyboard-aware-scroll' }));
vi.mock('expo-secure-store', () => ({ WHEN_UNLOCKED_THIS_DEVICE_ONLY: 'device-only' }));
vi.mock('../modules/po-device-key', () => ({}));
vi.mock('../src/services/accountClient', () => ({
  selectedIdentityIssuer: async () => 'https://identity.example',
  loadLocalAccount: async () => fake.account,
  createAccountClient: async () => ({
    session: async () => (fake.sessionId ? { id: fake.sessionId } : undefined),
    request: async () => ({}),
  }),
}));
vi.mock('@agimon-ai/po-identity/account', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-identity/account')>()),
  readAccountRosters: fake.rosters,
  consumeAccountEvictions: fake.consume,
}));
vi.mock('../src/services/hostSnapshots', () => ({ hostSnapshots: { open: () => ({ read: () => undefined }) } }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () => ({
  Sheet: 'sheet',
  SheetContent: 'sheet-content',
  SheetBody: 'sheet-body',
  fontOf: (font: string) => font,
}));
vi.mock('../src/components/ConnectCard', () => ({ ConnectCard: 'connect' }));
vi.mock('../src/screens/HostsView', () => ({
  ComputerDetailView: 'computer-detail',
  ComputerRemovalView: 'computer-removal',
  HostsView: 'hosts',
  LinkHostsView: 'link',
  HostConfirmationView: 'confirmation',
  AddHostView: 'add',
}));
vi.mock('../src/services/hostLinkBroker', () => ({
  createHostLinkBroker: () => ({
    prepare: fake.prepare,
    accept: fake.accept,
    discard: fake.discard,
    links: fake.links,
    unlink: fake.unlink,
  }),
}));

import type { HostRuntimes, HostRuntimeState } from '../src/app/hostRuntimes';
import {
  AddHostRoute,
  applyAccountEvictions,
  computerOwner,
  computerStatus,
  HostsRoute,
  hostViewRecords,
  LinkHostsRoute,
} from '../src/app/HostsRoutes';
import { HostLinkConfirmationNeeded } from '../src/dataTypes/hostLinkErrors';

const states = [
  { host: { id: 'phone-a', origin: 'https://a.example', label: 'phone' }, status: 'connected' },
  { host: { id: 'phone-b', origin: 'https://b.example', label: 'phone' }, status: 'connected' },
] as HostRuntimeState[];
const prepared = { inviteId: 'invite', expiresAt: Date.now() + 60_000 };
const flush = async () => {
  for (let i = 0; i < 20; i++) await Promise.resolve();
};
const render = (route: () => ReactElement) => {
  fake.cursor = 0;
  const tree = route();
  for (const run of fake.pending.splice(0)) run();
  return tree;
};
const unmount = () => {
  for (const effect of fake.effects) effect?.cleanup?.();
};
function find(tree: unknown, type: string): Record<string, unknown> | undefined {
  if (Array.isArray(tree)) {
    for (const child of tree) {
      const found = find(child, type);
      if (found) return found;
    }
    return undefined;
  }
  if (tree && typeof tree === 'object' && 'props' in tree) {
    const element = tree as ReactElement<Record<string, unknown>>;
    if (element.type === (type as unknown)) return element.props;
    return find(element.props.children, type);
  }
  return undefined;
}
function props(tree: unknown, type: string): Record<string, unknown> {
  const found = find(tree, type);
  if (!found) throw new Error(`Missing ${type}`);
  return found;
}
const link = () => LinkHostsRoute({ states, onDone: fake.done });
let hostStates = states;
const hosts = () =>
  HostsRoute({
    states: hostStates,
    manager: () => ({ forget: fake.forget }) as unknown as HostRuntimes,
    onAdd: fake.done,
    onLink: fake.done,
  });
const call = (model: Record<string, unknown>, name: string, ...args: unknown[]) =>
  (model[name] as (...args: unknown[]) => void)(...args);

afterEach(() => vi.useRealTimers());

beforeEach(() => {
  hostStates = states;
  fake.focused = true;
  fake.account = undefined;
  vi.clearAllMocks();
  fake.cursor = 0;
  fake.values = [];
  fake.effects = [];
  fake.pending = [];
  fake.prepare.mockResolvedValue(prepared);
  fake.accept.mockResolvedValue(undefined);
  fake.forget.mockResolvedValue(undefined);
  fake.links.mockImplementation(async (id: string) => ({
    hostId: id === 'phone-a' ? 'remote-a' : 'remote-b',
    peers: [
      {
        hostId: id === 'phone-a' ? 'remote-b' : 'remote-a',
        url: id === 'phone-a' ? 'https://b.example' : 'https://a.example',
        urlGeneration: 0,
      },
    ],
  }));
  fake.unlink.mockResolvedValue(undefined);
});

it('locks Back and suppresses blur and unmount cancellation while saving trust', () => {
  const onLeave = vi.fn();
  const route = () => AddHostRoute({ connect: { onPair: vi.fn() }, onLeave, finishing: true });
  render(route);
  expect(fake.preventRemove).toHaveBeenCalledWith(true, expect.any(Function));
  fake.focused = false;
  render(route);
  unmount();
  expect(onLeave).not.toHaveBeenCalled();
});

it('keeps Add host inside a keyboard-aware scroll view that handles Connect taps', () => {
  const tree = render(() => AddHostRoute({ connect: { onPair: vi.fn() }, onLeave: vi.fn() }));
  const scroll = props(tree, 'keyboard-aware-scroll');
  expect(scroll).toMatchObject({ enabled: true, keyboardShouldPersistTaps: 'handled' });
  expect(props(scroll.children, 'connect')).toMatchObject({ cameraEnabled: true });
  unmount();
});

it('requires two distinct UI confirmations, blocks duplicate taps and claims linked only after accept', async () => {
  let model = props(render(link), 'link');
  call(model, 'onConfirm');
  call(model, 'onConfirm');
  expect(fake.prepare).toHaveBeenCalledOnce();
  expect(fake.accept).not.toHaveBeenCalled();
  await flush();
  model = props(render(link), 'link');
  expect(model.phase).toBe('confirm');
  call(model, 'onConfirm');
  call(model, 'onConfirm');
  expect(fake.accept).toHaveBeenCalledExactlyOnceWith(prepared, expect.any(AbortSignal));
  await flush();
  expect(props(render(link), 'link').phase).toBe('linked');
  unmount();
});
it('discards an ephemeral invitation on cancel and does not accept it', async () => {
  call(props(render(link), 'link'), 'onConfirm');
  await flush();
  call(props(render(link), 'link'), 'onCancel');
  expect(fake.discard).toHaveBeenCalledWith(prepared);
  expect(fake.done).toHaveBeenCalledOnce();
  expect(fake.accept).not.toHaveBeenCalled();
  unmount();
});
it('cancels during preparation and discards a late result after unmount', async () => {
  let finish!: (value: typeof prepared) => void;
  fake.prepare.mockReturnValueOnce(
    new Promise((resolve) => {
      finish = resolve;
    }),
  );
  call(props(render(link), 'link'), 'onConfirm');
  const signal = fake.prepare.mock.calls[0][2] as AbortSignal;
  unmount();
  expect(signal.aborted).toBe(true);
  finish(prepared);
  await flush();
  expect(fake.discard).toHaveBeenCalledWith(prepared);
  expect(fake.accept).not.toHaveBeenCalled();
});
it('reports accept partial failure without success and requires a new A ceremony', async () => {
  fake.accept.mockRejectedValueOnce(new Error('Second host refused'));
  call(props(render(link), 'link'), 'onConfirm');
  await flush();
  call(props(render(link), 'link'), 'onConfirm');
  await flush();
  const model = props(render(link), 'link');
  expect(model.phase).toBe('error');
  expect(model.error).toContain('Refresh Hosts');
  call(model, 'onConfirm');
  await flush();
  expect(fake.prepare).toHaveBeenCalledTimes(2);
  unmount();
});
it('retries only B after a denied ceremony that sent no accept', async () => {
  fake.accept.mockRejectedValueOnce(new HostLinkConfirmationNeeded({ message: 'That was cancelled.' }));
  call(props(render(link), 'link'), 'onConfirm');
  await flush();
  call(props(render(link), 'link'), 'onConfirm');
  await flush();
  const model = props(render(link), 'link');
  expect(model.phase).toBe('confirm');
  expect(model.error).toContain('No link was completed');
  call(model, 'onConfirm');
  await flush();
  expect(fake.prepare).toHaveBeenCalledOnce();
  expect(fake.accept).toHaveBeenCalledTimes(2);
  expect(props(render(link), 'link').phase).toBe('linked');
  unmount();
});

it('expires A confirmation without attempting B', async () => {
  vi.useFakeTimers();
  const expiring = { ...prepared, expiresAt: Date.now() + 1_000 };
  fake.prepare.mockResolvedValueOnce(expiring);
  call(props(render(link), 'link'), 'onConfirm');
  await flush();
  expect(props(render(link), 'link').phase).toBe('confirm');
  vi.advanceTimersByTime(1_000);
  expect(props(render(link), 'link').phase).toBe('error');
  expect(fake.discard).toHaveBeenCalledWith(expiring);
  expect(fake.accept).not.toHaveBeenCalled();
  unmount();
});

it('invalidates A confirmation when a host picker changes', async () => {
  call(props(render(link), 'link'), 'onConfirm');
  await flush();
  call(props(render(link), 'link'), 'onSecondHost', 'phone-a');
  expect(fake.discard).toHaveBeenCalledWith(prepared);
  call(props(render(link), 'link'), 'onConfirm');
  expect(fake.accept).not.toHaveBeenCalled();
  unmount();
});
it('forgets by explicit phone UUID, requires confirmation and keeps failed revocation retryable', async () => {
  fake.forget.mockRejectedValueOnce(new Error('Remote revocation failed'));
  render(hosts);
  await flush();
  call(props(render(hosts), 'hosts'), 'onForget', 'phone-b');
  expect(fake.forget).not.toHaveBeenCalled();
  const tree = render(hosts);
  const content = props(tree, 'sheet').children as ReactElement<{ children: ReactElement }>;
  expect(content.type).toBe('sheet-content');
  expect(content.props.children.type).toBe('sheet-body');
  expect((content.props.children.props as { children: ReactElement }).children.type).toBe('confirmation');
  let model = props(tree, 'confirmation');
  call(model, 'onConfirm');
  call(model, 'onConfirm');
  await flush();
  expect(fake.forget).toHaveBeenCalledExactlyOnceWith('phone-b');
  model = props(render(hosts), 'confirmation');
  expect(model.error).toContain('Remote revocation failed');
  call(model, 'onConfirm');
  await flush();
  expect(fake.forget).toHaveBeenCalledTimes(2);
  unmount();
});
it('unlinks with phone UUID plus remote peer identity, never a second phone UUID', async () => {
  render(hosts);
  await flush();
  const model = props(render(hosts), 'hosts');
  const links = model.links as { id: string }[];
  expect(links).toHaveLength(1);
  call(model, 'onUnlink', links[0]!.id);
  call(props(render(hosts), 'confirmation'), 'onConfirm');
  await flush();
  expect(fake.unlink).toHaveBeenCalledExactlyOnceWith('phone-a', 'remote-b', expect.any(AbortSignal));
  expect(fake.forget).not.toHaveBeenCalled();
  unmount();
});

it('does not cancel confirmed forget when the manager publishes its removal before cache cleanup settles', async () => {
  let finish!: () => void;
  fake.forget.mockImplementationOnce(() => {
    hostStates = [states[0]!];
    return new Promise<void>((resolve) => {
      finish = resolve;
    });
  });
  render(hosts);
  await flush();
  call(props(render(hosts), 'hosts'), 'onForget', 'phone-b');
  call(props(render(hosts), 'confirmation'), 'onConfirm');
  render(hosts);
  await flush();
  finish();
  await flush();
  expect(props(render(hosts), 'sheet').open).toBe(false);
  expect(fake.forget).toHaveBeenCalledExactlyOnceWith('phone-b');
  unmount();
});
it('does not label a one-sided relationship as mutually linked', async () => {
  fake.links.mockImplementation(async (id: string) => ({
    hostId: id === 'phone-a' ? 'remote-a' : 'remote-b',
    peers: id === 'phone-a' ? [{ hostId: 'remote-b', url: 'https://b.example', urlGeneration: 0 }] : [],
  }));
  render(hosts);
  await flush();
  expect((props(render(hosts), 'hosts').links as { status: string }[])[0]!.status).toContain('Only one host');
  unmount();
});

it('names the owner in words, never as a raw account ID', () => {
  const you = { issuer: 'https://id.example', subject: 'xWlqTU3VMcgchEkpmJDSOQ7y59G0c2lz' };
  expect(computerOwner(you, you)).toBe('You');
  expect(computerOwner(you, { ...you, subject: 'someone-else' })).toBe('Another account');
  expect(computerOwner(you, undefined)).toBe('Another account');
  expect(computerOwner(undefined, you)).toBeUndefined();
});

it('follows account removals for the signed-in owner only, and forgets without a second revoke', async () => {
  const person = { issuer: 'https://identity.example', subject: 'person' };
  const forget = vi.fn(async () => undefined);
  const manager = {
    forget,
    snapshot: () => [
      { host: { id: 'mine', person }, status: 'connected' },
      { host: { id: 'theirs', person: { ...person, subject: 'someone-else' } }, status: 'connected' },
      { host: { id: 'unlinked' }, status: 'connected' },
    ],
  } as unknown as HostRuntimes;
  fake.account = undefined;
  await applyAccountEvictions(manager);
  fake.account = { ...person };
  await applyAccountEvictions(manager);
  fake.account = { ...person, trust: 'hardware' };
  fake.sessionId = 'someone-else';
  await applyAccountEvictions(manager);
  expect(fake.rosters).not.toHaveBeenCalled();
  fake.sessionId = 'person';
  await applyAccountEvictions(undefined);
  await applyAccountEvictions(manager);
  expect(fake.rosters).toHaveBeenCalledOnce();
  expect(fake.consume.mock.calls[0]![1].map(({ id }) => id)).toEqual(['mine']);
  await fake.consume.mock.calls[0]![2]('mine');
  expect(forget).toHaveBeenCalledExactlyOnceWith('mine', false);
});

it('maps every runtime status consistently across list and detail, including update_required', () => {
  const cases: readonly [HostRuntimeState['status'], string][] = [
    ['connected', 'Online'],
    ['connecting', 'Connecting'],
    ['update_required', 'Needs update'],
    ['disconnected', 'Offline'],
  ];
  for (const [status, label] of cases) {
    expect(computerStatus(status)).toBe(label);
    const single = [{ host: states[0]!.host, status }] as HostRuntimeState[];
    expect(hostViewRecords(single)[0]!.status).toBe(label);
    const detail = () =>
      HostsRoute({
        states: single,
        manager: () => undefined,
        onAdd: vi.fn(),
        onLink: vi.fn(),
        initialDetail: 'phone-a',
      });
    expect(props(render(detail), 'computer-detail').status).toBe(label);
    unmount();
    fake.values = [];
    fake.effects = [];
  }
});

it('leaves detail once when the host disappears without an active forget, and reports rename results', async () => {
  const onDone = vi.fn();
  const rename = vi.fn(async () => undefined);
  let current = [states[0]!];
  const route = () =>
    HostsRoute({
      states: current,
      manager: () => ({ forget: fake.forget, rename }) as unknown as HostRuntimes,
      onAdd: vi.fn(),
      onLink: vi.fn(),
      initialDetail: 'phone-a',
      onDone,
    });
  render(route);
  const onRename = props(render(route), 'computer-detail').onRename as (name: string) => Promise<boolean>;
  await expect(onRename('Studio')).resolves.toBe(true);
  expect(rename).toHaveBeenCalledWith('phone-a', 'Studio');

  rename.mockRejectedValueOnce(new Error('Rename failed'));
  await expect(onRename('Bad')).resolves.toBe(false);
  expect(props(render(route), 'computer-detail').renameError).toBe('Rename failed');

  // Host disappears while no forget is running -> onDone fires exactly once.
  current = [];
  render(route);
  render(route);
  expect(onDone).toHaveBeenCalledOnce();
  unmount();
});

it('keeps the confirmation open with the translated message when Forget is refused during a rescan', async () => {
  const rescanning = 'Po is pairing with this computer right now. Finish or cancel pairing, then try Forget again.';
  fake.forget.mockRejectedValueOnce(new Error(rescanning));
  const onDone = vi.fn();
  const single = [states[0]!];
  const route = () =>
    HostsRoute({
      states: single,
      manager: () => ({ forget: fake.forget }) as unknown as HostRuntimes,
      onAdd: vi.fn(),
      onLink: vi.fn(),
      initialDetail: 'phone-a',
      onDone,
    });
  render(route);
  await flush();
  call(props(render(route), 'computer-detail'), 'onForget');
  call(props(render(route), 'confirmation'), 'onConfirm');
  await flush();
  expect(props(render(route), 'sheet').open).toBe(true);
  expect(props(render(route), 'confirmation').error).toBe(rescanning);
  expect(onDone).not.toHaveBeenCalled();
  unmount();
});
