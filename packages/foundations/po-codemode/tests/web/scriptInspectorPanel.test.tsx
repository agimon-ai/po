// @vitest-environment jsdom
import { slotPropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { act, type ReactNode } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  ScriptInspectorPanel,
  scriptInspectorTab,
} from '../../src/extensions/workspaces/sessions/(frontend)/_components/ScriptInspectorPanel';
import {
  backgroundScripts,
  backgroundScriptsChannel,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/backgroundScriptsStore';
import {
  fetchScriptDetail,
  type ScriptInspectResult,
} from '../../src/extensions/workspaces/sessions/(frontend)/_lib/scriptInspectApi';
import type { BackgroundScriptDetailFull } from '../../src/types/backgroundScripts';

const domClient = 'react-dom/client';
const {
  createRoot,
}: {
  createRoot(container: Element): { render(children: ReactNode): void; unmount(): void };
} = await import(domClient);

vi.mock('../../src/extensions/workspaces/sessions/(frontend)/_lib/scriptInspectApi', () => ({
  fetchScriptDetail: vi.fn(),
}));

const mockedFetch = vi.mocked(fetchScriptDetail);

function makeDetail(overrides: Partial<BackgroundScriptDetailFull> = {}): BackgroundScriptDetailFull {
  return {
    unchanged: false,
    rev: 1,
    phase: 'live',
    script: {
      id: 'bg-1',
      label: '// Crawl the docs site',
      startedAt: '2026-12-07T00:00:00.000Z',
      status: 'running',
      callsCount: 2,
      lastCall: 'logsink.search',
      inspectable: true,
    },
    code: '// Crawl the docs site\nawait logsink.search({ query: "timeout" });',
    codeTruncated: false,
    consoleTail: ['[13:18:02] Visiting docs'],
    outputTruncated: false,
    calls: [
      { name: 'logsink.search', args: { query: 'timeout' }, ok: true, ms: 142 },
      { name: 'browser.navigate', args: { url: 'https://docs.po.dev' }, ok: true, ms: 820 },
    ],
    totalCalls: 2,
    omittedCallsCount: 0,
    callsTruncated: false,
    imageCount: 0,
    ...overrides,
  };
}

async function mountInspector(overrides: Partial<Parameters<typeof slotPropsFixture>[0]> = {}) {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  const container = document.createElement('div');
  document.body.appendChild(container);
  const root = createRoot(container);
  const fixture = slotPropsFixture({ sessionId: 's1', surfaceVisible: true, ...overrides });
  const sendSessionFrame = vi.fn();
  const baseProps = { ...fixture.props, sendSessionFrame };
  await act(async () => root.render(<ScriptInspectorPanel {...baseProps} scriptId="bg-1" />));
  const find = (id: string) => container.querySelector<HTMLElement>(`[data-testid="${id}"]`);
  const rerender = async (next: Partial<typeof baseProps>) => {
    await act(async () => root.render(<ScriptInspectorPanel {...baseProps} {...next} scriptId="bg-1" />));
  };
  return {
    container,
    find,
    sendSessionFrame,
    rerender,
    unmount: async () => {
      await act(async () => root.unmount());
      container.remove();
    },
  };
}

afterEach(() => {
  vi.useRealTimers();
  mockedFetch.mockReset();
  backgroundScripts.reset();
});

describe('ScriptInspectorPanel foreground polling, auth wipe, and offline bounds', () => {
  it('polls every 2s while visible, pauses with zero requests when surfaceVisible is false, and refreshes on return', async () => {
    vi.useFakeTimers();
    const detail = makeDetail();
    mockedFetch
      .mockResolvedValueOnce({ kind: 'ok', detail })
      .mockResolvedValueOnce({ kind: 'unchanged', rev: 1, script: detail.script })
      .mockResolvedValueOnce({
        kind: 'ok',
        detail: makeDetail({ rev: 2, totalCalls: 60, omittedCallsCount: 10, callsTruncated: true, imageCount: 2 }),
      });

    const tab = scriptInspectorTab({ id: 'bg-1', label: '// Crawl the docs site' });
    expect(tab.id).toBe('codemode-script-bg-1');

    const view = await mountInspector({ surfaceVisible: true });
    try {
      expect(mockedFetch).toHaveBeenCalledTimes(1);
      expect(view.find('script-inspector-polling')?.getAttribute('data-polling')).toBe('live');

      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(mockedFetch).toHaveBeenCalledTimes(2);
      expect(mockedFetch).toHaveBeenLastCalledWith('s1', 'bg-1', 1, expect.any(AbortSignal));

      // Hide surface -> Paused, zero background polling requests
      await view.rerender({ surfaceVisible: false });
      expect(view.find('script-inspector-polling')?.getAttribute('data-polling')).toBe('paused');
      await act(async () => vi.advanceTimersByTimeAsync(10_000));
      expect(mockedFetch).toHaveBeenCalledTimes(2);

      // Return to foreground -> 1 immediate refresh
      await view.rerender({ surfaceVisible: true });
      expect(mockedFetch).toHaveBeenCalledTimes(3);
      expect(view.find('script-inspector-calls-truncated')?.textContent).toContain('Showing 2 of 60 (58 omitted)');
      expect(view.find('script-inspector-images-note')?.textContent).toContain('2 images emitted');
    } finally {
      await view.unmount();
    }
  });

  it('immediately wipes cached snapshot on authGeneration change or 401/403/404 without retaining stale content', async () => {
    vi.useFakeTimers();
    mockedFetch
      .mockResolvedValueOnce({ kind: 'ok', detail: makeDetail() })
      .mockResolvedValueOnce({ kind: 'offline', aborted: false, message: 'Offline' })
      .mockResolvedValueOnce({ kind: 'ok', detail: makeDetail() })
      .mockResolvedValueOnce({ kind: 'unauthorized', status: 403, message: 'Forbidden' })
      .mockResolvedValue({ kind: 'unauthorized', status: 403, message: 'Forbidden' });

    const view = await mountInspector({ authGeneration: '0:h1:0', surfaceVisible: true });
    try {
      expect(view.find('script-inspector-title')?.textContent).toContain('Crawl the docs site');

      // Rotate authGeneration while offline -> cache immediately wiped, never shown under new auth identity
      await view.rerender({ authGeneration: '1:h1:0' });
      expect(view.find('script-inspector-title')).toBeNull();
      expect(view.find('script-inspector-offline')).not.toBeNull();

      // Reload then receive 403 -> cache wiped and Access unavailable rendered
      await act(async () => view.find('script-inspector-offline')?.querySelector('button')?.click());
      expect(view.find('script-inspector-title')).not.toBeNull();

      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(view.find('script-inspector-title')).toBeNull();
      expect(view.find('script-inspector-unauthorized')).not.toBeNull();
    } finally {
      await view.unmount();
    }
  });

  it('distinguishes 502/503 Host unavailable from status 0 Offline and enforces finite offline freshness bounds', async () => {
    vi.useFakeTimers();
    const base = Date.parse('2026-12-07T12:00:00.000Z');
    vi.setSystemTime(base);

    // 1. Live snapshot stays readable offline until fetchedAt + 10m, then clears automatically
    mockedFetch
      .mockResolvedValueOnce({ kind: 'ok', detail: makeDetail() })
      .mockResolvedValueOnce({ kind: 'host-unavailable', status: 502, message: 'Host down' });

    const view = await mountInspector({ surfaceVisible: true });
    try {
      await act(async () => vi.advanceTimersByTimeAsync(2_000));
      expect(view.find('script-inspector-banner')?.getAttribute('data-banner-kind')).toBe('host-unavailable');
      expect(view.find('script-inspector-banner')?.textContent).toContain('Host unavailable');

      // Advance past 10 minutes without any fresh 200 -> cached live snapshot expires automatically
      await act(async () => vi.advanceTimersByTimeAsync(601_000));
      expect(view.find('script-inspector-title')).toBeNull();
      expect(view.find('script-inspector-host-unavailable')).not.toBeNull();
    } finally {
      await view.unmount();
    }

    // 2. Terminal snapshot stays readable offline until script.expiresAt, then clears automatically
    const termBase = Date.now();
    const terminalDetail = makeDetail({
      rev: 5,
      phase: 'terminal',
      script: {
        id: 'bg-1',
        label: '// Finished task',
        startedAt: new Date(termBase - 60_000).toISOString(),
        endedAt: new Date(termBase - 5_000).toISOString(),
        expiresAt: new Date(termBase + 30_000).toISOString(),
        status: 'terminal',
        outcome: 'completed',
        callsCount: 2,
        inspectable: true,
      },
      outputText: '{"ok":true}',
    });
    mockedFetch
      .mockResolvedValueOnce({ kind: 'ok', detail: terminalDetail })
      .mockResolvedValueOnce({ kind: 'offline', aborted: false, message: 'Offline' });

    const termView = await mountInspector({ surfaceVisible: true });
    try {
      expect(termView.find('script-inspector-status')?.textContent).toContain('Completed');
      await act(async () => termView.find('script-inspector-refresh')!.click());
      expect(termView.find('script-inspector-banner')?.getAttribute('data-banner-kind')).toBe('offline');
      // Still within 30s expiresAt -> snapshot remains visible
      expect(termView.find('script-inspector-title')?.textContent).toContain('Finished task');

      // Past 30s expiresAt -> cache expires automatically
      await act(async () => vi.advanceTimersByTimeAsync(31_000));
      expect(termView.find('script-inspector-title')).toBeNull();
      expect(termView.find('script-inspector-offline')).not.toBeNull();
    } finally {
      await termView.unmount();
    }
  });

  it('hides Stop for view-only actors while keeping read-only inspection and stops polling when evicted', async () => {
    mockedFetch.mockResolvedValueOnce({ kind: 'ok', detail: makeDetail() } as ScriptInspectResult);
    const view = await mountInspector({ canInteract: false, surfaceVisible: true });
    try {
      expect(view.find('script-inspector-title')?.textContent).toContain('Crawl the docs site');
      expect(view.find('script-inspector-stop')).toBeNull();

      // Live feed evicts reporting snapshot -> inspector transitions to unavailable immediately
      await act(async () => {
        backgroundScriptsChannel.apply('s1', {
          scripts: [
            {
              id: 'bg-1',
              label: '// Crawl the docs site',
              startedAt: '2026-12-07T00:00:00.000Z',
              status: 'reporting',
              inspectable: false,
            },
          ],
          recent: [],
        });
      });
      expect(view.find('script-inspector-expired')).not.toBeNull();
    } finally {
      await view.unmount();
    }
  });
});
