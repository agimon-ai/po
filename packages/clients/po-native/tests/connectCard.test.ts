import { PAIRING_REQUEST_TTL_MS } from '@agimon-ai/po-remote/remoteContract';
import type { ReactElement } from 'react';
import { beforeEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  cursor: 0,
  active: true,
  values: [] as unknown[],
  refs: [] as { current: unknown }[],
  effects: [] as Array<{ deps?: readonly unknown[]; cleanup?: () => void }>,
  pending: [] as Array<() => void>,
  permission: { granted: false, canAskAgain: true } as { granted: boolean; canAskAgain: boolean } | null,
  requestPermission: vi.fn(async () => ({ granted: false, canAskAgain: true })),
  getPermission: vi.fn(async () => ({ granted: false, canAskAgain: true })),
  openSettings: vi.fn(async () => undefined),
}));

vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useState: (initial: unknown) => {
    const index = state.cursor++;
    if (!(index in state.values)) state.values[index] = typeof initial === 'function' ? initial() : initial;
    return [
      state.values[index],
      (next: unknown) => {
        state.values[index] = typeof next === 'function' ? next(state.values[index]) : next;
      },
    ];
  },
  useRef: (initial: unknown) => {
    const index = state.cursor++;
    return state.refs[index] ?? (state.refs[index] = { current: initial });
  },
  useEffect: (run: () => void | (() => void), deps?: readonly unknown[]) => {
    const index = state.cursor++;
    const previous = state.effects[index];
    if (!previous || !deps || deps.some((value, i) => value !== previous.deps?.[i])) {
      previous?.cleanup?.();
      state.effects[index] = { deps };
      state.pending.push(() => {
        state.effects[index]!.cleanup = run() || undefined;
      });
    }
  },
}));
vi.mock('expo-camera', () => ({
  CameraView: 'camera',
  useCameraPermissions: () => [state.permission, state.requestPermission, state.getPermission],
}));
vi.mock('react-native', () => ({
  Text: 'text',
  View: 'view',
  Linking: { openSettings: state.openSettings },
  AppState: {
    currentState: 'active',
    addEventListener: () => ({ remove: vi.fn() }),
  },
}));
vi.mock('react-native-unistyles', () => ({
  StyleSheet: { create: () => ({ corner: () => ({}), title: () => ({}), body: () => ({}) }) },
}));
vi.mock('@agimon-ai/po-native-components/surfaceActivity', () => ({ useSurfaceActivity: () => state.active }));
vi.mock('@agimon-ai/po-native-components', () => ({
  AlertIcon: 'alert-icon',
  Button: 'button',
  Input: 'input',
  Label: 'label',
  Panel: 'panel',
  Spinner: 'spinner',
  fontOf: (value: string) => value,
}));

import { ConnectCard, type ConnectCardProps } from '../src/components/ConnectCard';

function elements(node: unknown): ReactElement<Record<string, unknown>>[] {
  if (Array.isArray(node)) return node.flatMap(elements);
  if (!node || typeof node !== 'object' || !('props' in node)) return [];
  const element = node as ReactElement<Record<string, unknown>>;
  return [element, ...elements(element.props.children)];
}

function render(props: ConnectCardProps) {
  state.cursor = 0;
  const tree = ConnectCard(props);
  for (const run of state.pending.splice(0)) run();
  return elements(tree);
}

const flush = async () => {
  for (let i = 0; i < 10; i++) await Promise.resolve();
};

beforeEach(() => {
  state.cursor = 0;
  state.values = [];
  state.refs = [];
  state.effects = [];
  state.pending = [];
  state.permission = { granted: false, canAskAgain: true };
  vi.clearAllMocks();
});

it('shows retry copy when denied with canAskAgain, and lets paste + Connect pair without requesting camera', async () => {
  const onPair = vi.fn();
  state.requestPermission.mockResolvedValueOnce({ granted: false, canAskAgain: true });
  let nodes = render({ onPair });
  const scanBtn = nodes.find((n) => n.type === ('button' as unknown) && n.props.children === 'Scan the code')!;
  (scanBtn.props.onPress as () => void)();
  await flush();

  nodes = render({ onPair });
  expect(nodes.some((n) => n.props.children === 'Scan the code')).toBe(true);
  expect(nodes.some((n) => n.props.children === 'Camera access is needed to scan. Try again, or paste the link.')).toBe(
    true,
  );

  // Paste a valid link and press Connect: pairs without calling requestPermission again.
  state.requestPermission.mockClear();
  const input = nodes.find((n) => n.type === ('input' as unknown))!;
  (input.props.onChangeText as (v: string) => void)('https://pair.example/#secret');
  nodes = render({ onPair });
  const connectBtn = nodes.find((n) => n.type === ('button' as unknown) && n.props.children === 'Connect')!;
  (connectBtn.props.onPress as () => void)();
  expect(onPair).toHaveBeenCalledExactlyOnceWith('https://pair.example/#secret');
  expect(state.requestPermission).not.toHaveBeenCalled();
});

it('replaces Scan with Open Settings when permanently blocked, and lets paste + Connect pair without camera', () => {
  state.permission = { granted: false, canAskAgain: false };
  const onPair = vi.fn();
  let nodes = render({ onPair });
  expect(nodes.some((n) => n.props.children === 'Scan the code')).toBe(false);
  const openBtn = nodes.find((n) => n.type === ('button' as unknown) && n.props.children === 'Open Settings')!;
  (openBtn.props.onPress as () => void)();
  expect(state.openSettings).toHaveBeenCalledOnce();
  expect(nodes.some((n) => String(n.props.children).includes('Camera access is off for Po'))).toBe(true);

  const input = nodes.find((n) => n.type === ('input' as unknown))!;
  (input.props.onChangeText as (v: string) => void)('https://pair.example/#blocked');
  nodes = render({ onPair });
  const connectBtn = nodes.find((n) => n.type === ('button' as unknown) && n.props.children === 'Connect')!;
  (connectBtn.props.onPress as () => void)();
  expect(onPair).toHaveBeenCalledExactlyOnceWith('https://pair.example/#blocked');
  expect(state.requestPermission).not.toHaveBeenCalled();
});

it('hides paste while busy, shows Cancel then Scan again at expiry, and starts one fresh scan without replaying the old link', async () => {
  vi.useFakeTimers();
  try {
    state.permission = { granted: true, canAskAgain: true };
    const onPair = vi.fn();
    const onCancel = vi.fn();
    let clock = 1_000_000;
    const now = () => clock;

    // Busy with time left -> no paste field, button reads Cancel.
    const waiting = render({ onPair, onCancel, busy: true, now, waitStartedAt: clock });
    expect(waiting.some((n) => n.type === ('input' as unknown))).toBe(false);
    expect(waiting.find((n) => n.type === ('button' as unknown))!.props.children).toBe('Cancel');

    // Advance past expiry -> no paste field, button reads Scan again.
    clock += PAIRING_REQUEST_TTL_MS + 5_000;
    vi.advanceTimersByTime(5_000);
    const expired = render({ onPair, onCancel, busy: true, now, waitStartedAt: 1_000_000 });
    expect(expired.some((n) => n.type === ('input' as unknown))).toBe(false);
    const scanAgain = expired.find((n) => n.type === ('button' as unknown))!;
    expect(scanAgain.props.children).toBe('Scan again');

    // Pressing Scan again cancels and schedules one fresh scan once idle.
    (scanAgain.props.onPress as () => void)();
    expect(onCancel).toHaveBeenCalledOnce();

    // Transitions to idle -> starts camera once, never replays old link.
    render({ onPair, onCancel, busy: false, now });
    await flush();
    const active = render({ onPair, onCancel, busy: false, now });
    expect(active.some((n) => n.type === ('camera' as unknown))).toBe(true);
    expect(onPair).not.toHaveBeenCalled();
  } finally {
    vi.useRealTimers();
  }
});

it('suspends approval ticks without extending the deadline on return', () => {
  vi.useFakeTimers();
  try {
    const props = { busy: true, onPair: vi.fn(), onCancel: vi.fn(), now: Date.now };
    render(props);
    expect(vi.getTimerCount()).toBe(1);
    state.active = false;
    render(props);
    expect(vi.getTimerCount()).toBe(0);
    vi.advanceTimersByTime(PAIRING_REQUEST_TTL_MS + 1);
    state.active = true;
    render(props);
    expect(render(props).some((node) => node.props.children === 'Scan again')).toBe(true);
    render({ ...props, busy: false });
  } finally {
    state.active = true;
    vi.useRealTimers();
  }
});

it('gates stale camera callbacks on focus and locks repeated scans for one second', async () => {
  vi.useFakeTimers();
  try {
    state.permission = { granted: true, canAskAgain: true };
    const onPair = vi.fn();
    const scan = render({ onPair }).find((n) => n.props.children === 'Scan the code')!;
    (scan.props.onPress as () => void)();
    await flush();
    const camera = render({ onPair }).find((n) => n.type === ('camera' as unknown))!;
    const submit = camera.props.onBarcodeScanned as (event: { data: string }) => void;
    const event = { data: 'https://pair.example/pair#secret' };
    render({ onPair, cameraEnabled: false });
    submit(event);
    expect(onPair).not.toHaveBeenCalled();
    render({ onPair });
    submit(event);
    submit(event);
    expect(onPair).toHaveBeenCalledOnce();
    expect(render({ onPair }).find((n) => n.props.children === 'Scan the code')?.props.disabled).toBe(true);
    vi.advanceTimersByTime(1000);
    expect(render({ onPair }).find((n) => n.props.children === 'Scan the code')?.props.disabled).toBe(false);
  } finally {
    vi.useRealTimers();
  }
});

it('permanently masks the pasted fragment and clears the input after submission', () => {
  const onPair = vi.fn();
  const input = render({ onPair }).find((node) => node.type === ('input' as unknown))!;
  const url = 'https://pair.example/pair#secret';
  (input.props.onChangeText as (url: string) => void)(url);
  const nodes = render({ onPair });
  expect(nodes.find((node) => node.type === input.type)?.props.secureTextEntry).toBe(true);
  expect(nodes.some((node) => node.props.children === 'Show' || String(node.props.children).includes('#secret'))).toBe(
    false,
  );
  (nodes.find((node) => node.props.children === 'Connect')!.props.onPress as () => void)();
  expect(onPair).toHaveBeenCalledWith(url);
  expect(render({ onPair }).find((node) => node.type === input.type)?.props.value).toBe('');
});

it('only displays negotiated comparison codes and removes cancel while finishing', () => {
  const props = { onPair: vi.fn(), onCancel: vi.fn(), busy: true };
  const text = (progress: ConnectCardProps['progress']) =>
    render({ ...props, progress }).map((node) => node.props.children);
  expect(text({ phase: 'waiting', code: '5NEG' })).toContain(
    'Match code 5NEG on your computer. About 3 min left to approve.',
  );
  expect(text({ phase: 'waiting' })).toContain('About 3 min left to approve');
  expect(text({ phase: 'finishing' })).toContain('Finishing pairing');
  expect(text({ phase: 'finishing' })).not.toContain('Cancel');
});
