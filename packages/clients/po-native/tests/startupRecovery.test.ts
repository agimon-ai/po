import { createElement, type ComponentType, type ReactElement } from 'react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

const hookState = {
  slots: [] as unknown[],
  index: 0,
  effects: [] as { effect: () => void | (() => void); deps?: readonly unknown[]; cleanup?: () => void }[],
  effectIndex: 0,
};

function resetHooks() {
  hookState.slots = [];
  hookState.index = 0;
  hookState.effects = [];
  hookState.effectIndex = 0;
}

vi.mock('react', async (original) => {
  const actual = await original<typeof import('react')>();
  return {
    ...actual,
    useState<T>(initial: T | (() => T)) {
      const idx = hookState.index++;
      if (!(idx in hookState.slots)) {
        hookState.slots[idx] = typeof initial === 'function' ? (initial as () => T)() : initial;
      }
      const setState = (next: T | ((prev: T) => T)) => {
        const prev = hookState.slots[idx] as T;
        hookState.slots[idx] = typeof next === 'function' ? (next as (prev: T) => T)(prev) : next;
      };
      return [hookState.slots[idx] as T, setState] as const;
    },
    useCallback<T extends (...args: never[]) => unknown>(fn: T) {
      return fn;
    },
    useEffect(effect: () => void | (() => void), deps?: readonly unknown[]) {
      const idx = hookState.effectIndex++;
      const prev = hookState.effects[idx];
      const changed = !prev || !deps || !prev.deps || deps.some((dep, i) => !Object.is(dep, prev.deps![i]));
      if (changed) {
        prev?.cleanup?.();
        hookState.effects[idx] = { effect, deps, cleanup: undefined };
      }
    },
  };
});

vi.mock('react-native', () => ({
  Pressable: 'pressable',
  Text: 'text',
  View: 'view',
  StyleSheet: { create: <T>(styles: T) => styles },
}));

const { StartupBootstrap, StartupErrorBoundary, startupErrorMessage } = await import('../src/app/StartupRecovery');

function flushEffects() {
  for (const entry of hookState.effects) {
    if (entry.cleanup === undefined) {
      const cleanup = entry.effect();
      entry.cleanup = typeof cleanup === 'function' ? cleanup : () => undefined;
    }
  }
}

async function flushPromises() {
  for (let i = 0; i < 6; i += 1) await Promise.resolve();
}

function findByRole(node: unknown, role: string): ReactElement<Record<string, unknown>> | undefined {
  if (!node || typeof node !== 'object') return undefined;
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findByRole(child, role);
      if (found) return found;
    }
    return undefined;
  }
  const el = node as ReactElement<Record<string, unknown>>;
  if (el.props?.accessibilityRole === role) return el;
  if (typeof el.type === 'function' && !(el.type.prototype && 'isReactComponent' in el.type.prototype)) {
    return findByRole((el.type as (props: Record<string, unknown>) => unknown)(el.props), role);
  }
  return findByRole(el.props?.children, role);
}

function renderBootstrap(props: Parameters<typeof StartupBootstrap>[0]) {
  hookState.index = 0;
  hookState.effectIndex = 0;
  const tree = StartupBootstrap(props) as ReactElement<Record<string, unknown>> | null;
  flushEffects();
  return tree;
}

describe('startup failure recovery', () => {
  beforeEach(() => {
    resetHooks();
  });

  it('normalizes thrown errors to readable messages', () => {
    expect(startupErrorMessage(new Error('keychain locked'))).toBe('keychain locked');
    expect(startupErrorMessage(new Error('   '), 'fallback')).toBe('fallback');
    expect(startupErrorMessage('unexpected', 'fallback')).toBe('fallback');
  });

  it('shows initialError with a retry control and recovers when load succeeds on retry', async () => {
    const AppStub: ComponentType = () => createElement('view', null, 'loaded');
    const load = vi.fn(async () => AppStub);
    const props = { load, initialError: 'Native crypto unavailable.' };

    const failedTree = renderBootstrap(props);
    expect(load).not.toHaveBeenCalled();
    expect(findByRole(failedTree, 'alert')?.props.children).toBe('Native crypto unavailable.');

    const retry = findByRole(failedTree, 'button')!;
    (retry.props.onPress as () => void)();
    renderBootstrap(props);
    await flushPromises();
    expect(load).toHaveBeenCalledOnce();

    const readyTree = renderBootstrap(props);
    expect(readyTree?.type).toBe(StartupErrorBoundary);
    expect((readyTree!.props.children as ReactElement).type).toBe(AppStub);
  });

  it('shows a recoverable failure when async bootstrap rejects and retries cleanly', async () => {
    const AppStub: ComponentType = () => createElement('view', null, 'loaded');
    const onError = vi.fn();
    const load = vi
      .fn<() => Promise<ComponentType>>()
      .mockRejectedValueOnce(new Error('SecureStore locked'))
      .mockResolvedValueOnce(AppStub);
    const props = { load, onError };

    expect(renderBootstrap(props)).toBeNull();
    await flushPromises();

    const failedTree = renderBootstrap(props);
    expect(onError).toHaveBeenCalledOnce();
    expect(findByRole(failedTree, 'alert')?.props.children).toBe('SecureStore locked');

    (findByRole(failedTree, 'button')!.props.onPress as () => void)();
    renderBootstrap(props);
    await flushPromises();

    const readyTree = renderBootstrap(props);
    expect(load).toHaveBeenCalledTimes(2);
    expect(readyTree?.type).toBe(StartupErrorBoundary);
  });

  it('catches render errors inside StartupErrorBoundary and resets on retry', () => {
    const onRetry = vi.fn();
    const onError = vi.fn();
    const child = createElement('view', null, 'ok');
    const boundary = new StartupErrorBoundary({ children: child, onRetry, onError });
    const setState = vi.fn((next: { error: string | undefined }) => {
      boundary.state = next;
    });
    boundary.setState = setState;

    boundary.state = StartupErrorBoundary.getDerivedStateFromError(new Error('render boom'));
    boundary.componentDidCatch(new Error('render boom'), { componentStack: '' });
    expect(onError).toHaveBeenCalledOnce();

    const fallback = boundary.render() as ReactElement<Record<string, unknown>>;
    expect(fallback.props.message).toBe('render boom');

    (fallback.props.onRetry as () => void)();
    expect(boundary.state.error).toBeUndefined();
    expect(onRetry).toHaveBeenCalledOnce();
    expect(boundary.render()).toBe(child);
  });
});
