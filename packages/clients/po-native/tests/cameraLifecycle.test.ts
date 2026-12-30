import type { ReactElement } from 'react';
import { expect, it, vi } from 'vitest';

const hooks = vi.hoisted(() => ({
  cursor: 0,
  values: [] as unknown[],
  effects: [] as (() => void | (() => void))[],
  foreground: undefined as ((state: string) => void) | undefined,
  remove: vi.fn(),
}));
vi.mock('react', async (original) => ({
  ...(await original<typeof import('react')>()),
  useRef: (initial: unknown) => ({ current: initial }),
  useEffect: (effect: () => void | (() => void)) => {
    hooks.effects.push(effect);
  },
  useState: (initial: unknown) => {
    const index = hooks.cursor++;
    if (!(index in hooks.values)) hooks.values[index] = typeof initial === 'function' ? initial() : initial;
    return [
      hooks.values[index],
      (next: unknown) => {
        hooks.values[index] = next;
      },
    ];
  },
}));
vi.mock('expo-camera', () => ({ CameraView: 'camera', useCameraPermissions: () => [{ granted: true }, vi.fn()] }));
vi.mock('react-native', () => ({
  Text: 'text',
  View: 'view',
  AppState: {
    currentState: 'active',
    addEventListener: (_event: string, callback: (state: string) => void) => {
      hooks.foreground = callback;
      return { remove: hooks.remove };
    },
  },
}));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({ corner: () => ({}) }) } }));
vi.mock('@agimon-ai/po-native-components/surfaceActivity', () => ({ useSurfaceActivity: () => true }));
vi.mock('@agimon-ai/po-native-components', () => ({
  Panel: 'panel',
  Button: 'button',
  Input: 'input',
  Label: 'label',
}));

import { ConnectCard } from '../src/components/ConnectCard';

it('mounts the scanner only while enabled and foreground, and removes its listener', () => {
  const render = (cameraEnabled = true) => {
    hooks.cursor = 0;
    const tree = ConnectCard({ onPair: vi.fn(), cameraEnabled });
    const children = (tree.props as { children: ReactElement[] }).children;
    return {
      preview: (children[0].props as { children: ReactElement[] }).children[0].type,
      scan: children[1]?.props as { onPress: () => void } | undefined,
    };
  };
  const initial = render();
  expect(initial.preview).not.toBe('camera');
  const cleanups = hooks.effects.map((effect) => effect());
  initial.scan!.onPress();
  expect(render().preview).toBe('camera');
  hooks.foreground!('background');
  expect(render().preview).not.toBe('camera');
  hooks.foreground!('active');
  expect(render(false).preview).not.toBe('camera');
  expect(render().preview).toBe('camera');
  for (const cleanup of cleanups) cleanup?.();
  expect(hooks.remove).toHaveBeenCalledOnce();
});
