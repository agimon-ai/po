import { mkdir, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';

import { currentLiveRetention, type BrowseRuntime } from '@agimon-ai/po-browse-tool';
import type { PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createBrowseService } from '../../../src/services/browse';
import { createBrowserNamespace } from '../../../src/services/browserNamespace';
import { ownedPageInspector } from '../../../src/services/browserNamespace/live';
import type { BrowseHost } from '../../../src/services/browseRuntime/type';
import { createBrowseBinder } from '../../../src/services/browseSession';
import { hostPaths } from '../../fixtures/hostPaths';

vi.mock('node:fs/promises', async (original) => ({
  ...(await original<typeof import('node:fs/promises')>()),
  mkdir: vi.fn(),
  writeFile: vi.fn(),
}));
vi.mock('node:os', async (original) => ({ ...(await original<typeof import('node:os')>()), tmpdir: vi.fn() }));

function fixture(liveRetention: 'record' | 'ephemeral' = 'ephemeral') {
  const signal = new AbortController().signal;
  const pageId = 'p1';
  const entry = { id: pageId, ownerId: 'po-s1', browserId: 'b', extensionTabId: 3 };
  const bounds = { pid: 12, tabId: 3, chromeWindowId: 4, width: 400, height: 800, left: 100, top: 0 };
  const item = { tagName: 'button', role: 'button', field: { topRect: { x: 1, y: 1, width: 10, height: 10 } } };
  const response = { bounds, recording: false, controls: [item] };
  const liveViewport = vi.fn(async (_owner: string, _id: string, _retention: string, _read: boolean) => response);
  const call = vi.fn();
  const host = {
    call,
    closing: signal,
    runtime: {
      tools: new Map(),
      pageRegistry: { get: (id: string) => (id === pageId ? entry : undefined) },
      browserService: { liveViewport },
    } as unknown as BrowseRuntime,
    runPage: (_owner: string, _page: string, work: () => unknown) => work(),
  } as unknown as BrowseHost;
  const capture = vi.fn();
  const namespace = createBrowserNamespace(hostPaths, host, undefined, capture, capture);
  const browse = createBrowseService(createBrowseBinder(namespace, 's1'), ownedPageInspector(host, 's1', signal));
  const operation: PoCodemodeRun['operation'] = async (op, perform) => ({ value: await perform(op.args), notes: [] });
  const verifyWindow = vi.fn(async () => 6);
  const run = {
    sessionId: 's1',
    operation,
    onDispose: vi.fn(),
    signal,
    liveRetention,
    liveBrowse: { control: true, verifyWindow, fence: { check: vi.fn(), markDispatchStarted: vi.fn() } },
  };
  const session = browse.bind(run);
  return { host, session, browse, entry, pageId, run, response, liveViewport, capture, call, item, verifyWindow };
}
describe('Live Browse service', () => {
  it.each(['ephemeral', 'record'] as const)('uses only inline non-mutating viewport data for %s', async (retention) => {
    const { session, browse, pageId, run, liveViewport, capture, call, item } = fixture(retention);
    expect(await browse.inspectOwnedPageMeta(run, pageId)).toEqual({
      pageId,
      active: true,
      recording: false,
      windowId: 6,
    });
    expect(JSON.parse(await session.snapshot({ pageId }))).toEqual([item]);
    expect(await session.inspect({ pageId, selector: 'button' })).toEqual({
      tagName: 'button',
      role: 'button',
      rect: item.field.topRect,
    });
    expect(await session.inspect({ pageId, role: 'link' })).toBeNull();
    expect(liveViewport).toHaveBeenCalledWith('po-s1', pageId, retention, true);
    expect(call).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });
  describe.each(['ephemeral', 'record'] as const)('%s retention', (retention) => {
    it.each([10, 256])('keeps hooked snapshots over %i KiB inline without disk output', async (size) => {
      const { session, pageId, response, item, run, call, capture } = fixture(retention);
      response.controls = Array(Math.ceil((size * 1024) / JSON.stringify(item).length)).fill(item);
      const hook = vi.fn();
      run.operation = async (op, perform) => {
        expect(currentLiveRetention()).toBe(retention);
        const value = await perform(op.args);
        hook(value);
        return { value, notes: [] };
      };
      vi.clearAllMocks();
      const snapshot = await session.snapshot({ pageId });
      expect(snapshot.length).toBeGreaterThan(size * 1024);
      expect(snapshot).toBe(JSON.stringify(response.controls));
      expect(hook).toHaveBeenCalledWith(undefined);
      for (const output of [call, capture, tmpdir, mkdir, writeFile]) expect(output).not.toHaveBeenCalled();
    });
  });
  it('refuses all other members and all physical writes even with control', async () => {
    const { session, run, liveViewport, call, capture } = fixture();
    for (const [name, member] of Object.entries(session)) {
      if (['snapshot', 'inspect'].includes(name)) continue;
      await expect(member({ pageId: 'p1' })).rejects.toThrow(
        ['navigate', 'fill', 'click', 'pressKey'].includes(name)
          ? 'live_browse_write_not_qualified'
          : 'live_browse_member_not_allowed',
      );
    }
    run.liveBrowse.control = false;
    await expect(session.pressKey({ pageId: 'p1', key: 'Enter' })).rejects.toThrow('live_browse_control_required');
    expect(liveViewport).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });
  it('rejects unowned pages, missing page id, unsafe selectors, and another session', async () => {
    const { session, browse, entry, pageId, run, liveViewport } = fixture();
    await expect(session.snapshot()).rejects.toThrow('unsupported_browse_target_mapping');
    await expect(session.inspect({ pageId, selector: 'input[value]' })).rejects.toThrow(
      'live_browse_locator_not_allowed',
    );
    expect(await browse.inspectOwnedPageMeta({ ...run, sessionId: 'other' }, pageId)).toBeUndefined();
    entry.ownerId = '';
    expect(await browse.inspectOwnedPageMeta(run, pageId)).toBeUndefined();
    await expect(session.snapshot({ pageId })).rejects.toThrow('unsupported_browse_target_mapping');
    expect(liveViewport).not.toHaveBeenCalled();
  });
  it('reports recording but blocks ephemeral reads before requesting content', async () => {
    const { session, browse, pageId, run, response, liveViewport } = fixture();
    response.recording = true;
    expect((await browse.inspectOwnedPageMeta(run, pageId))?.recording).toBe(true);
    await expect(session.snapshot({ pageId })).rejects.toThrow('live_browse_recording_active');
    expect(liveViewport.mock.calls.every((args) => !args[3])).toBe(true);
  });
  it('drops asynchronous results on OS identity drift or disposal', async () => {
    const { session, pageId, run, liveViewport, verifyWindow } = fixture();
    verifyWindow.mockImplementation(async () => (liveViewport.mock.calls.some((args) => args[3]) ? 7 : 6));
    await expect(session.snapshot({ pageId })).rejects.toThrow('unsupported_browse_target_mapping');
    run.onDispose.mock.calls[0]![0]();
    await expect(session.snapshot({ pageId })).rejects.toThrow('unsupported_browse_target_mapping');
  });
});

describe('qualified local extension writes (synthetic only)', () => {
  afterEach(() => vi.unstubAllGlobals());
  it.each([
    ['click', 3],
    ['fill', 9],
    ['pressKey', 2],
    ['navigate', 1],
  ] as const)('fences %s before dispatch and throughout execution', async (name, count) => {
    const { host, session, browse, run, pageId, call, capture } = fixture();
    const { markDispatchStarted } = run.liveBrowse.fence;
    let revoked = false;
    const check = vi.fn(() => {
      if (revoked) throw new Error('revoked');
    });
    host.qualifiedLiveExtension = (page, tab, window) =>
      page === pageId && tab === 3 && window === 6 ? { check, visiblePoint: () => ({ x: 1, y: 2 }) } : undefined;
    expect(await browse.inspectOwnedPageMeta(run, pageId)).toMatchObject({ writeQualified: true });
    const step = vi.fn(async () => {});
    vi.stubGlobal('chrome', {
      debugger: { attach: vi.fn(), detach: vi.fn(), sendCommand: step },
      tabs: { update: step },
    });
    const invoke = () =>
      session[name]({ pageId, selector: 'button', value: 'x', key: 'Enter', url: 'https://example.test/' });
    revoked = true;
    await expect(invoke()).rejects.toThrow('revoked');
    expect(step).not.toHaveBeenCalled();
    expect(markDispatchStarted).not.toHaveBeenCalled();
    revoked = false;
    await invoke();
    expect(step).toHaveBeenCalledTimes(count);
    expect(markDispatchStarted).toHaveBeenCalledOnce();
    expect(markDispatchStarted).toHaveBeenCalledBefore(step);
    for (const [i, order] of step.mock.invocationCallOrder.entries()) {
      const prior = step.mock.invocationCallOrder[i - 1] ?? 0;
      expect(check.mock.invocationCallOrder.filter((v) => v > prior && v < order).length).toBeGreaterThanOrEqual(2);
    }
    step.mockClear().mockImplementationOnce(async () => {
      revoked = true;
    });
    await expect(invoke()).rejects.toThrow('uncertain');
    expect(step).toHaveBeenCalledOnce();
    expect(markDispatchStarted).toHaveBeenCalledTimes(2);
    expect(call).not.toHaveBeenCalled();
    expect(capture).not.toHaveBeenCalled();
  });
});
