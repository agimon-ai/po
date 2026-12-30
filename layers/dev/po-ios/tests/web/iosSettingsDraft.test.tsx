// @vitest-environment jsdom
import { act, createElement, type ReactNode } from 'react';
import { describe, expect, it, vi } from 'vitest';

import { IosSettingsView } from '../../src/extensions/(frontend)/setting/_components/IosSettingsView';
import { useIosSettings } from '../../src/extensions/(frontend)/setting/_lib/useIosSettings';
import type { IosSettingsViewProps } from '../../src/types/iosSettings';

const domClient = 'react-dom/client';
const { createRoot }: { createRoot(container: Element): { render(children: ReactNode): void; unmount(): void } } =
  await import(domClient);
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

const active = {
  active: true,
  configFile: '/isolated/config.yaml',
  phones: [],
  runtimes: [],
  applied: {
    pool: { minBooted: 0, maxBooted: 2, maxDevices: 4, idleShutdownMinutes: 10, waitTimeoutSeconds: 120 },
    availability: {},
  },
};

describe('Settings draft and conflict lifecycle, shared by web and native', () => {
  it('retains drafts on conflict and disconnect, reviews a fresh hash, step-up saves and reports pending activation', async () => {
    let view!: IosSettingsViewProps;
    let hash = 'v1';
    let offline = false;
    let rejectWrite = true;
    const values: Record<string, { value: string; origin: string }> = {};
    const request = vi.fn(async (_url: string) => {
      if (offline) throw new Error('offline');
      return Response.json({ hashes: { host: hash }, values });
    });
    const requestWithStepUp = vi.fn(async (_url: string, init?: RequestInit) => {
      if (rejectWrite) return Response.json({ error: 'conflict' }, { status: 409 });
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '') as {
        edits: Array<{ keyPath: string[]; value: string | number | null }>;
      };
      for (const edit of body.edits) {
        if (edit.value === null) delete values[edit.keyPath.join('.')];
        else values[edit.keyPath.join('.')] = { value: String(edit.value), origin: 'host' };
      }
      hash = 'v3';
      return Response.json({});
    });
    const invoke = vi.fn(async (_call: unknown) => active);
    function Harness() {
      view = useIosSettings({ request, requestWithStepUp }, invoke);
      return null;
    }
    const root = createRoot(document.createElement('div'));
    try {
      await act(async () => root.render(createElement(Harness)));
      expect(view.loading).toBe(false);
      await act(async () => view.onChange('teamId', 'ABCDE12345'));
      await act(async () => view.onSave());
      expect(view.conflict).toBe(true);
      expect(view.draft.teamId).toBe('ABCDE12345');
      expect(view.dirty).toBe(true);
      expect(JSON.parse(requestWithStepUp.mock.calls[0]![1]?.body as string)).toMatchObject({
        repoRoot: '',
        scope: 'host',
        expectedHash: 'v1',
        edits: [{ keyPath: ['ios', 'device', 'developmentTeam'], value: 'ABCDE12345' }],
      });
      // A retry while still conflicted does not write behind the person's back.
      await act(async () => view.onSave());
      expect(requestWithStepUp).toHaveBeenCalledTimes(1);
      hash = 'v2';
      values['ios.pool.maxBooted'] = { value: '3', origin: 'host' };
      await act(async () => view.onReload());
      expect(view.draft.teamId).toBe('ABCDE12345');
      expect(view.draft.maxRunning).toBe('3');
      expect(view.notice?.text).toContain('Changed on this computer: Running limit');
      expect(view.notice?.text).not.toContain('"maxRunning"');
      expect(view.notice?.tone).toBe('warning');
      expect(view.conflict).toBe(false);
      offline = true;
      await act(async () => view.onReload());
      expect(view.draft.teamId).toBe('ABCDE12345');
      expect(view.notice?.text).toContain('retained');
      expect(view.notice?.tone).toBe('error');
      offline = false;
      rejectWrite = false;
      await act(async () => view.onSave());
      const secondPut = JSON.parse(requestWithStepUp.mock.calls[1]![1]?.body as string);
      expect(secondPut.expectedHash).toBe('v2');
      expect(secondPut.edits).toEqual([{ keyPath: ['ios', 'device', 'developmentTeam'], value: 'ABCDE12345' }]);
      expect(view.dirty).toBe(false);
      expect(view.notice?.text).toContain('Pending activation');
      expect(view.notice?.tone).toBe('warning');
      expect(view.status?.applied?.developmentTeam).toBeUndefined();
      expect(invoke.mock.calls.every((call) => call.length === 1)).toBe(true);
      expect(requestWithStepUp.mock.calls.every(([url]) => url === '/api/settings/value')).toBe(true);
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('keeps edits made after an initial offline load when the host reconnects', async () => {
    let view!: IosSettingsViewProps;
    let online = false;
    const request = async () => {
      if (!online) throw new Error('offline');
      return Response.json({ hashes: { host: 'fresh' }, values: {} });
    };
    const invoke = async () => active;
    function Harness() {
      view = useIosSettings({ request, requestWithStepUp: request }, invoke);
      return null;
    }
    const root = createRoot(document.createElement('div'));
    try {
      await act(async () => root.render(createElement(Harness)));
      await act(async () => view.onChange('teamId', 'ABCDE12345'));
      online = true;
      await act(async () => view.onReload());
      expect(view.draft.teamId).toBe('ABCDE12345');
      expect(view.dirty).toBe(true);
      await act(async () => view.onDiscard());
      expect(view.draft.teamId).toBe('');
      expect(view.dirty).toBe(false);
      expect(view.notice?.tone).toBe('info');
    } finally {
      await act(async () => root.unmount());
    }
  });

  it('handles refresh with no host change, post-save concurrent host change, 02 -> 2 confirmation, denied step-up, and changed row markers', async () => {
    let view!: IosSettingsViewProps;
    let hash = 'v1';
    const values: Record<string, { value: string; origin: string }> = {
      'ios.pool.maxBooted': { value: '1', origin: 'host' },
    };
    let onPut:
      | ((body: { edits: Array<{ keyPath: string[]; value: string | number | null }> }) => Response | Promise<Response>)
      | undefined;
    const request = vi.fn(async () => Response.json({ hashes: { host: hash }, values }));
    const requestWithStepUp = vi.fn(async (_url: string, init?: RequestInit) => {
      const body = JSON.parse(typeof init?.body === 'string' ? init.body : '') as {
        edits: Array<{ keyPath: string[]; value: string | number | null }>;
      };
      if (onPut) return onPut(body);
      for (const edit of body.edits) {
        if (edit.value === null) delete values[edit.keyPath.join('.')];
        else values[edit.keyPath.join('.')] = { value: String(edit.value), origin: 'host' };
      }
      hash = `${hash}+`;
      return Response.json({});
    });
    const invoke = vi.fn(async () => active);
    function Harness() {
      view = useIosSettings({ request, requestWithStepUp }, invoke);
      return createElement(IosSettingsView, view);
    }
    const container = document.createElement('div');
    const root = createRoot(container);
    try {
      await act(async () => root.render(createElement(Harness)));

      // Refresh with no host change keeps "Unsaved changes."
      await act(async () => view.onChange('teamId', 'ABCDE12345'));
      expect(container.querySelector('[data-changed="true"]')).not.toBeNull();
      await act(async () => view.onReload());
      expect(view.notice).toEqual({ text: 'Unsaved changes.', tone: 'warning' });
      expect(view.draft.teamId).toBe('ABCDE12345');

      // Discard clears changed marker
      await act(async () => view.onDiscard());
      expect(container.querySelector('[data-changed="true"]')).toBeNull();

      // 1 -> 02 -> Save -> read 2: no conflict, no changed marker, no second PUT
      await act(async () => view.onChange('maxRunning', '02'));
      await act(async () => view.onSave());
      expect(view.conflict).toBe(false);
      expect(view.dirty).toBe(false);
      expect(view.draft.maxRunning).toBe('2');
      expect(container.querySelector('[data-changed="true"]')).toBeNull();
      expect(requestWithStepUp).toHaveBeenCalledTimes(1);

      // Denied step-up keeps the draft and sets error tone
      onPut = async () => {
        throw new Error('Step-up denied');
      };
      await act(async () => view.onChange('teamId', 'FGHIJ67890'));
      await act(async () => view.onSave());
      expect(view.draft.teamId).toBe('FGHIJ67890');
      expect(view.notice).toEqual({ text: 'Step-up denied', tone: 'error' });

      // Host changes Running limit between write and read-back while Team ID is overwritten:
      // draft takes the host Running limit, so a later PUT never contains Running limit.
      onPut = async () => {
        values['ios.pool.maxBooted'] = { value: '3', origin: 'host' };
        values['ios.device.developmentTeam'] = { value: 'OTHER12345', origin: 'host' };
        hash = 'v-concurrent';
        return Response.json({});
      };
      await act(async () => view.onSave());
      expect(view.conflict).toBe(true);
      expect(view.draft.maxRunning).toBe('3');
      expect(view.draft.teamId).toBe('FGHIJ67890');
      onPut = undefined;
      await act(async () => view.onReload());
      await act(async () => view.onSave());
      const lastPut = JSON.parse(requestWithStepUp.mock.calls.at(-1)![1]?.body as string);
      expect(lastPut.edits).toEqual([{ keyPath: ['ios', 'device', 'developmentTeam'], value: 'FGHIJ67890' }]);
    } finally {
      await act(async () => root.unmount());
    }
  });
});
