// @vitest-environment jsdom
import type { TransientTab, WebPluginRuntime } from '@agimon-ai/po-core/web';
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, createElement, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { IosActivityPanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/IosActivityPanel';
import { IosDevicePanel } from '../../src/extensions/workspaces/sessions/(frontend)/_components/IosDevicePanel';
import {
  iosActivity,
  iosActivityChannel,
  startIosRuntime,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/iosActivityStore';
import type { IosBuildShareReply, IosDeviceView, IosFrameReply } from '../../src/types/iosUi';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const SESSION_ID = 's1';
const FRAME_SRC = 'data:image/png;base64,YQ==';
const simA: IosDeviceView = {
  id: 'sim-0000-3F9A21',
  name: 'iPhone 16 Pro',
  model: 'iPhone 16 Pro',
  runtime: 'iOS 18.5',
  lifecycle: 'booted',
  kind: 'simulator',
  detail: 'booted',
  state: 'owned',
  leaseId: 'lease-a',
  capture: 'available',
};
const simB: IosDeviceView = {
  ...simA,
  id: 'sim-0000-B07C5E',
  leaseId: 'lease-b',
};

let stopRuntime: (() => void) | undefined;
afterEach(() => {
  stopRuntime?.();
  stopRuntime = undefined;
  iosActivity.reset();
});

describe('iOS Activity and Device viewer interactions', () => {
  it('gives duplicate same-name simulators distinct View screen names and opens distinct viewer tabs', async () => {
    iosActivityChannel.apply(SESSION_ID, { supported: true, devices: [simA, simB] });
    const opened: TransientTab[] = [];
    const { props } = slotPropsFixture({ sessionId: SESSION_ID });
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          createElement(IosActivityPanel, {
            ...props,
            variant: 'tab',
            openTransientTab: (tab) => opened.push(tab),
          }),
        ),
      );
      const buttons = [...container.querySelectorAll('button')].filter((b) => b.textContent?.includes('View screen'));
      expect(buttons).toHaveLength(2);
      expect(buttons[0]?.getAttribute('aria-label')).toBe('View screen: iPhone 16 Pro (3F9A21)');
      expect(buttons[1]?.getAttribute('aria-label')).toBe('View screen: iPhone 16 Pro (B07C5E)');
      await act(async () => {
        buttons[0]?.click();
        buttons[1]?.click();
      });
      expect(opened.map((tab) => tab.label)).toEqual(['iPhone 16 Pro (3F9A21)', 'iPhone 16 Pro (B07C5E)']);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('handles T3 share reasons, canOpen suffix, clipboard denial, warning while preparing, unsupported inventory with build, and A -> B replacement during Copy', async () => {
    const buildA = {
      id: 'build-a',
      name: 'A.ipa',
      artifactPath: 'a.ipa',
      size: 1024 * 1024,
      registeredAt: '2026-06-01',
    };
    const buildB = {
      id: 'build-b',
      name: 'B.ipa',
      artifactPath: 'b.ipa',
      size: 1024 * 1024,
      registeredAt: '2026-06-02',
    };

    // Unsupported inventory + registered build still allows sharing
    iosActivityChannel.apply(SESSION_ID, { supported: false, devices: [], build: buildA });
    let resolveShare!: (reply: IosBuildShareReply) => void;
    const invokeServerMethod = vi.fn(
      () =>
        new Promise<IosBuildShareReply>((resolve) => {
          resolveShare = resolve;
        }),
    );
    stopRuntime = startIosRuntime({ invokeServerMethod } as unknown as WebPluginRuntime);

    const writeText = vi.fn<(_text: string) => Promise<void>>();
    Object.defineProperty(navigator, 'clipboard', { value: { writeText }, configurable: true });

    const { props } = slotPropsFixture({ sessionId: SESSION_ID });
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(
          createElement(IosActivityPanel, {
            ...props,
            variant: 'tab',
            fileTabFor: (path) => ({ id: path, label: path, panel: () => null }),
          }),
        ),
      );
      const copyBtn = () =>
        [...container.querySelectorAll('button')].find(
          (b) => b.textContent?.includes('Copy') || b.textContent?.includes('Preparing'),
        );
      const downloadBtn = () =>
        [...container.querySelectorAll('button')].find((b) => b.textContent?.includes('Download build'));

      expect(downloadBtn()?.disabled).toBe(false);
      expect(copyBtn()?.disabled).toBe(false);

      // Press Copy on A: only Copy shows Preparing link, both disabled, 10-minute warning stays visible
      await act(async () => {
        copyBtn()?.click();
      });
      expect(container.textContent).toContain('Links expire after 10 minutes.');
      expect(downloadBtn()?.disabled).toBe(true);
      expect(downloadBtn()?.textContent).toContain('Download build');
      expect(copyBtn()?.disabled).toBe(true);
      expect(copyBtn()?.textContent).toContain('Preparing link');

      // Build B arrives while A's Copy is still pending -> B is usable at once!
      const resolveA = resolveShare;
      await act(async () => {
        iosActivityChannel.apply(SESSION_ID, { supported: false, devices: [], build: buildB });
      });
      expect(downloadBtn()?.disabled).toBe(false);
      expect(copyBtn()?.disabled).toBe(false);
      expect(copyBtn()?.textContent).toContain('Copy download link');

      // Start Copy on B, then let A resolve late: A posts no notice and does NOT clear B's progress
      await act(async () => {
        copyBtn()?.click();
      });
      const resolveB = resolveShare;
      await act(async () => {
        resolveA({ ok: true, url: 'https://host.test/secret-a', expiresAt: Date.now() + 60_000 });
        await Promise.resolve();
      });
      expect(copyBtn()?.disabled).toBe(true);
      expect(container.querySelector('[role="status"]')).toBeNull();

      // Now let B resolve, with clipboard denied -> shows copyFailed with error tone and no URL
      writeText.mockRejectedValueOnce(new Error('denied'));
      await act(async () => {
        resolveB({ ok: true, url: 'https://host.test/secret-b', expiresAt: Date.now() + 60_000 });
        await Promise.resolve();
        await Promise.resolve();
      });
      const status = container.querySelector('[role="status"]');
      expect(status?.textContent).toBe('Could not copy the link. Use Download build instead.');
      expect(status?.className).toContain('text-po-red');
      expect(status?.textContent).not.toContain('https://');

      // Reason mapping with canOpen=false vs canOpen=true
      await act(async () => {
        copyBtn()?.click();
      });
      await act(async () => {
        resolveShare({ ok: false, reason: 'remote-off', message: 'server secret' });
        await Promise.resolve();
      });
      expect(container.querySelector('[role="status"]')?.textContent).toContain('You can still open it in Po.');
      expect(container.querySelector('[role="status"]')?.className).toContain('text-po-red');

      // Re-render without artifactTab (canOpen=false) -> no "You can still open it in Po."
      await act(async () =>
        root.render(
          createElement(IosActivityPanel, {
            ...props,
            variant: 'tab',
            fileTabFor: () => undefined,
          }),
        ),
      );
      await act(async () => {
        copyBtn()?.click();
      });
      await act(async () => {
        resolveShare({ ok: false, reason: 'remote-off', message: 'server secret' });
        await Promise.resolve();
      });
      expect(container.querySelector('[role="status"]')?.textContent).toBe(
        'Remote access is off for this computer. Turn it on in Settings to share build links.',
      );
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('keeps viewer out of Released during transient inventory read failure and resumes polling when the same lease returns', async () => {
    iosActivityChannel.apply(SESSION_ID, { supported: true, devices: [simA] });
    const invokeServerMethod = vi.fn(async (): Promise<IosFrameReply> => ({
      state: 'ok',
      src: FRAME_SRC,
      hash: 'h1',
      capturedAt: 1,
    }));
    stopRuntime = startIosRuntime({ invokeServerMethod } as unknown as WebPluginRuntime);

    const { props } = slotPropsFixture({ sessionId: SESSION_ID });
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () =>
        root.render(createElement(IosDevicePanel, { ...props, opened: simA, label: 'iPhone 16 Pro (3F9A21)' })),
      );
      expect(container.querySelector('img')).not.toBeNull();
      const callsBeforeError = invokeServerMethod.mock.calls.length;

      // Transient read failure: devices: [] + error
      await act(async () => {
        iosActivityChannel.apply(SESSION_ID, {
          supported: false,
          devices: [],
          error: 'Po could not read this session’s iOS devices.',
        });
      });
      expect(container.querySelector('img')).toBeNull();
      expect(container.textContent).toContain('Connection unavailable');
      expect(container.textContent).toContain("Po cannot read this session's devices right now.");
      expect(container.textContent).not.toContain('ownership changed');

      // Same lease confirmed again: polling resumes
      await act(async () => {
        iosActivityChannel.apply(SESSION_ID, { supported: true, devices: [simA] });
      });
      expect(invokeServerMethod.mock.calls.length).toBeGreaterThan(callsBeforeError);
      expect(container.querySelector('img')).not.toBeNull();
    } finally {
      await act(async () => root.unmount());
    }
  });
});
