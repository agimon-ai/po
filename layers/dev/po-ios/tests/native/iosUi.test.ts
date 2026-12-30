import type { WebPluginRuntime, WebPluginSlotProps } from '@agimon-ai/po-core/native';
import { renderPlugin } from '@agimon-ai/po-web-dashboard/testing';
import { createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

const captured = vi.hoisted(() => ({
  buttons: [] as Array<{ variant?: string; size?: string; label: string; onPress?: () => void }>,
  viewStyles: [] as Array<Record<string, unknown>>,
}));

vi.mock('react-native', () => ({
  AppState: {
    currentState: 'active',
    addEventListener: () => ({ remove: () => undefined }),
  },
  Image: (props: Record<string, unknown>) => createElement('img', { alt: props.accessibilityLabel }),
  ScrollView: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  Text: ({ children }: { children?: ReactNode }) => createElement('span', null, children),
  View: ({ children, style }: { children?: ReactNode; style?: Record<string, unknown> }) => {
    if (style && typeof style === 'object') captured.viewStyles.push(style);
    return createElement('div', null, children);
  },
}));

vi.mock('react-native-unistyles', () => ({
  StyleSheet: {
    create: (
      factory: (theme: {
        spacing: (n: number) => number;
        colors: Record<string, string>;
        fontFamily: { sans: string };
        fontSize: { sm: number; base: number };
        lineHeight: { sm: number; base: number };
      }) => Record<string, unknown>,
    ) =>
      factory({
        spacing: (n: number) => n * 4,
        colors: { bg: '#2e3440', panel: '#2b313d', deep: '#232831', border: '#434c5e', hi: '#eceff4', dim: '#9aa4b8' },
        fontFamily: { sans: 'sans' },
        fontSize: { sm: 13, base: 15 },
        lineHeight: { sm: 18, base: 21 },
      }),
  },
}));

vi.mock('@agimon-ai/po-native-components', () => ({
  fontOf: (family: string) => family,
  Button: ({
    variant,
    size,
    onPress,
    children,
  }: {
    variant?: string;
    size?: string;
    onPress?: () => void;
    children?: ReactNode;
  }) => {
    const label = typeof children === 'string' ? children : '';
    captured.buttons.push({ variant, size, label, onPress });
    return createElement('button', { 'data-variant': variant, 'data-size': size }, children);
  },
}));

vi.mock('@agimon-ai/po-core/native', async (importOriginal) => {
  const actual = await importOriginal<typeof import('@agimon-ai/po-core/native')>();
  return {
    ...actual,
    useT: () => (_key: string, fallback: string) => fallback,
  };
});

import {
  IosDevicePanel,
  iosDeviceTab,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/IosDevicePanel.native';
import { IosDeviceView } from '../../src/extensions/workspaces/sessions/(frontend)/_components/IosDeviceView.native';
import {
  iosActivity,
  iosActivityChannel,
  iosActivityPending,
  iosActivitySource,
  fetchIosFrame,
  shareIosBuild,
  startIosRuntime,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/iosActivityStore.native';
import type { IosDeviceView as Device } from '../../src/types/iosUi';

let stop: (() => void) | undefined;
afterEach(() => {
  stop?.();
  stop = undefined;
  iosActivity.reset();
  captured.buttons.length = 0;
  captured.viewStyles.length = 0;
});

const owned: Device = {
  id: 'sim',
  name: 'Real simulator',
  detail: 'iOS',
  kind: 'simulator',
  state: 'owned',
  leaseId: 'lease',
  capture: 'available',
};

describe('native iOS session lifecycle and authenticated actions', () => {
  it('isolates session inventory and clears it on channel drop', () => {
    iosActivityChannel.apply('one', iosActivityChannel.parse({ supported: true, devices: [owned] })!);
    iosActivityChannel.apply('two', iosActivityChannel.parse({ supported: true, devices: [] })!);
    expect(iosActivitySource.isActive('one')).toBe(true);
    expect(iosActivitySource.isActive('two')).toBe(false);
    iosActivityChannel.drop('one');
    expect(iosActivitySource.isActive('one')).toBe(false);
    expect(iosActivity.select(iosActivity.store.state, 'one').devices).toEqual([]);
  });

  it('binds and disposes the host method invoker, never a daemon URL', async () => {
    const invokeServerMethod = vi.fn(async () => ({ state: 'released' }));
    stop = startIosRuntime({ invokeServerMethod } as unknown as WebPluginRuntime);
    expect(await fetchIosFrame('one', 'lease')).toEqual({ state: 'released' });
    expect(invokeServerMethod).toHaveBeenCalledWith({
      mount: { scope: 'session', sessionId: 'one' },
      service: 'ios',
      method: 'frame',
      input: { leaseId: 'lease' },
    });
    stop();
    expect(await fetchIosFrame('one', 'lease')).toMatchObject({ state: 'error' });
    expect(invokeServerMethod).toHaveBeenCalledTimes(1);
  });

  it('keeps failure text and bearer links out of persistent store state', async () => {
    const invokeServerMethod = vi.fn(async () => {
      throw new Error('https://host/bearer-secret');
    });
    stop = startIosRuntime({ invokeServerMethod } as unknown as WebPluginRuntime);
    const reply = await shareIosBuild('one', 'build');
    expect(reply.ok).toBe(false);
    expect(JSON.stringify(reply)).not.toContain('bearer-secret');
    expect(JSON.stringify(iosActivity.store.state)).not.toContain('bearer-secret');
  });

  it('returns the pending sentinel before the first payload and preserves share reasons', async () => {
    expect(iosActivity.select(iosActivity.store.state, 'unseen')).toBe(iosActivityPending);
    iosActivityChannel.apply('unseen', { supported: false, devices: [] });
    expect(iosActivity.select(iosActivity.store.state, 'unseen')).not.toBe(iosActivityPending);

    for (const reason of ['remote-off', 'missing', 'changed', 'unavailable'] as const) {
      stop?.();
      const invokeServerMethod = vi.fn(async () => ({ ok: false, reason, message: 'https://secret/token' }));
      stop = startIosRuntime({ invokeServerMethod } as unknown as WebPluginRuntime);
      const reply = await shareIosBuild('unseen', 'build');
      expect(reply).toMatchObject({ ok: false, reason });
      expect(JSON.stringify(reply)).not.toContain('secret');
    }
  });

  it('opts native iosDeviceTab into composerAside without composerContext and wires Ask Po with 44pt+ 4-sided tap bounds', () => {
    const tab = iosDeviceTab(owned);
    expect(tab).toMatchObject({ id: 'ios-device-sim-lease', retainComposer: true, composerAside: true });
    expect(tab.composerContext).toBeUndefined();

    iosActivityChannel.apply('one', iosActivityChannel.parse({ supported: true, devices: [owned] })!);
    const openConversation = vi.fn();
    const closeTransientTab = vi.fn();
    const slotProps = {
      sessionId: 'one',
      closeTransientTab,
      openConversation,
    } as unknown as WebPluginSlotProps;

    renderPlugin(IosDevicePanel, { ...slotProps, opened: owned });

    const askPo = captured.buttons.find((button) => button.label === 'Ask Po');
    const closeView = captured.buttons.find((button) => button.label === 'Close view');
    expect(askPo).toMatchObject({ variant: 'primary', size: 'sm' });
    expect(closeView).toMatchObject({ variant: 'outline', size: 'sm' });

    const actionsStyle = captured.viewStyles.find(
      (style) => style.flexWrap === 'wrap' && typeof style.minHeight === 'number',
    );
    expect(actionsStyle).toBeDefined();
    expect(Number(actionsStyle?.minHeight)).toBeGreaterThanOrEqual(44);
    expect(Number(actionsStyle?.padding)).toBeGreaterThanOrEqual(8);
    expect(Number(actionsStyle?.columnGap)).toBeGreaterThanOrEqual(16);
    expect(Number(actionsStyle?.rowGap)).toBeGreaterThanOrEqual(16);

    askPo?.onPress?.();
    expect(openConversation).toHaveBeenCalledOnce();
    expect(closeTransientTab).not.toHaveBeenCalled();

    captured.buttons.length = 0;
    renderPlugin(IosDeviceView, {
      name: owned.name,
      status: 'Updated just now',
      frame: createElement('div'),
      onClose: closeTransientTab,
    });
    expect(captured.buttons.find((button) => button.label === 'Ask Po')).toBeUndefined();
    expect(captured.buttons.find((button) => button.label === 'Close view')).toBeDefined();
  });
});
