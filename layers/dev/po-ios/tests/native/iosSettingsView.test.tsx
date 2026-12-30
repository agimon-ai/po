// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({
  KeyboardAvoidingView: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  ScrollView: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  View: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
}));

vi.mock('react-native-unistyles', () => ({
  StyleSheet: {
    create: (fn: (theme: Record<string, unknown>) => Record<string, unknown>) =>
      fn({
        colors: {
          bg: '#000',
          panel: '#111',
          deep: '#000',
          border: '#333',
          'border-soft': '#222',
          hi: '#fff',
          text: '#eee',
          dim: '#999',
          blue: '#0af',
          yellow: '#fa0',
          red: '#f00',
        },
        spacing: (n: number) => n * 4,
        borderRadius: { lg: 8, md: 6 },
        fontFamily: { sans: 'sans', mono: 'mono' },
        fontSize: { '2xl': 24, lg: 18, base: 16, sm: 14 },
        lineHeight: { '2xl': 32, lg: 24, base: 22, sm: 20 },
      }),
  },
}));

vi.mock('@agimon-ai/po-native-components', () => ({
  fontOf: (name: string) => name,
  Panel: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  Input: ({
    value,
    onChangeText,
    disabled,
    accessibilityLabel,
  }: {
    value?: string;
    onChangeText?: (v: string) => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) =>
    createElement('input', {
      'aria-label': accessibilityLabel,
      value,
      disabled,
      onChange: (e: { target: { value: string } }) => onChangeText?.(e.target.value),
    }),
  Button: ({
    children,
    onPress,
    disabled,
    accessibilityLabel,
  }: {
    children?: ReactNode;
    onPress?: () => void;
    disabled?: boolean;
    accessibilityLabel?: string;
  }) =>
    createElement('button', { type: 'button', disabled, 'aria-label': accessibilityLabel, onClick: onPress }, children),
  DropdownMenu: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DropdownMenuTrigger: ({ children, accessibilityLabel }: { children?: ReactNode; accessibilityLabel?: string }) =>
    createElement('button', { type: 'button', 'data-trigger': 'true', 'aria-label': accessibilityLabel }, children),
  DropdownMenuContent: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  DropdownMenuRadioGroup: ({
    value,
    onValueChange,
    children,
  }: {
    value: string;
    onValueChange: (v: string) => void;
    children?: ReactNode;
  }) =>
    createElement(
      'div',
      {
        'data-radio-group': value,
        onClick: (e: MouseEvent) => {
          const item = (e.target as HTMLElement)?.closest?.('[data-radio-value]');
          const next = item?.getAttribute('data-radio-value');
          if (next !== null && next !== undefined) onValueChange(next);
        },
      },
      children,
    ),
  DropdownMenuRadioItem: ({ value, children }: { value: string; children?: ReactNode }) =>
    createElement('button', { type: 'button', 'data-radio-value': value }, children),
}));

import { IosSettingsView } from '../../src/extensions/(frontend)/setting/_components/IosSettingsView.native';
import { useIosSettings } from '../../src/extensions/(frontend)/setting/_lib/useIosSettings';
import type { IosSettingsViewProps } from '../../src/types/iosSettings';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

describe('native IosSettingsView Automatic round trip', () => {
  it('picks Automatic for model and runtime, sends null in PUT, reloads, and still reads Automatic', async () => {
    let view!: IosSettingsViewProps;
    let hash = 'v1';
    const values: Record<string, { value: string; origin: string }> = {
      'ios.pool.deviceType': { value: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro', origin: 'host' },
      'ios.pool.runtime': { value: 'com.apple.CoreSimulator.SimRuntime.iOS-18-5', origin: 'host' },
    };
    const request = vi.fn(async () => Response.json({ hashes: { host: hash }, values }));
    const requestWithStepUp = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '') as {
        edits: Array<{ keyPath: string[]; value: string | number | null }>;
      };
      for (const edit of body.edits) {
        if (edit.value === null) delete values[edit.keyPath.join('.')];
        else values[edit.keyPath.join('.')] = { value: String(edit.value), origin: 'host' };
      }
      hash = 'v2';
      return Response.json({});
    });
    const invoke = vi.fn(async () => ({
      active: true,
      configFile: '/isolated/config.yaml',
      phones: [],
      runtimes: [
        {
          identifier: 'com.apple.CoreSimulator.SimRuntime.iOS-18-5',
          name: 'iOS 18.5',
          isAvailable: true,
          models: [{ identifier: 'com.apple.CoreSimulator.SimDeviceType.iPhone-16-Pro', name: 'iPhone 16 Pro' }],
        },
      ],
      applied: {
        pool: { minBooted: 0, maxBooted: 2, maxDevices: 4, idleShutdownMinutes: 10, waitTimeoutSeconds: 120 },
        availability: {},
      },
    }));

    function Harness() {
      view = useIosSettings({ request, requestWithStepUp }, invoke);
      return createElement(IosSettingsView, view);
    }

    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(Harness)));

      // Initially triggers show friendly names, not raw identifiers
      const triggers = () => [...container.querySelectorAll('[data-trigger="true"]')];
      expect(triggers()[0]?.textContent).toBe('iPhone 16 Pro');
      expect(triggers()[1]?.textContent).toBe('iOS 18.5');

      // Pick Automatic for both model and runtime
      const automaticItems = [...container.querySelectorAll('[data-radio-value="__automatic__"]')];
      expect(automaticItems).toHaveLength(2);
      await act(async () => {
        (automaticItems[0] as HTMLButtonElement).click();
        (automaticItems[1] as HTMLButtonElement).click();
      });
      expect(view.draft.model).toBe('');
      expect(view.draft.runtime).toBe('');

      // Press Save changes -> PUT sends null for both
      const saveBtn = [...container.querySelectorAll('button')].find((b) => b.textContent === 'Save changes');
      await act(async () => {
        saveBtn?.click();
      });
      expect(requestWithStepUp).toHaveBeenCalledTimes(1);
      const putBody = JSON.parse(requestWithStepUp.mock.calls[0]![1]?.body as string);
      expect(putBody.edits).toEqual([
        { keyPath: ['ios', 'pool', 'deviceType'], value: null },
        { keyPath: ['ios', 'pool', 'runtime'], value: null },
      ]);

      // Reload -> triggers still read Automatic
      await act(async () => view.onReload());
      expect(triggers()[0]?.textContent).toBe('Automatic');
      expect(triggers()[1]?.textContent).toBe('Automatic');
    } finally {
      await act(async () => root.unmount());
    }
  });
});
