import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import { PO_CODEMODE_CONTRACT, type PoCodemodeNamespace, type PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { PO_LANG_CONTRACT, PO_PERSON_LOCALE_CONTRACT, formatMessage, type LocaleTag } from '@agimon-ai/po-core/locale';
import type { PoBrowserSessionService } from '@agimon-ai/po-core/platform';
import { PO_BROWSER_SESSION_CONTRACT, PoServerScope, type PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import { edgeBrowsePlugin } from '../../../src/services/edgeBrowsePlugin';
import { createEdgeBrowserNamespace } from '../../../src/services/edgeBrowserNamespace';

const TAB = { pageId: 'p1', url: 'https://example.com/', title: 'Example' };
const LINK = 'https://live.example/secret-token';

function setup(run: Partial<PoCodemodeRun> = {}) {
  const browser = {
    abiVersion: 1,
    navigate: vi.fn(async () => TAB),
    snapshot: vi.fn(),
    click: vi.fn(async () => TAB),
    fill: vi.fn(async () => TAB),
    pressKey: vi.fn(async () => TAB),
    screenshot: vi.fn(async () => ({ ...TAB, data: 'iVBORw0KGgo=', mimeType: 'image/png' as const })),
    listPages: vi.fn(async () => [TAB]),
    closePage: vi.fn(async () => undefined),
    close: vi.fn(async () => undefined),
    liveView: vi.fn(async () => ({ url: LINK, expiresAt: '2030-01-01T00:00:00.000Z' })),
    handoff: vi.fn(async () => ({ handoffId: 'h1', liveViewUrl: LINK, expiresAt: '2030-01-01T00:00:00.000Z' })),
    handoffStatus: vi.fn(async () => ({ state: 'done' as const, tab: TAB })),
  } satisfies PoBrowserSessionService;
  const notify = vi.fn();
  const emitImage = vi.fn(() => ({ emitted: true as const }));
  const namespace = createEdgeBrowserNamespace({ sessionId: 's1', browser, notify });
  const members = namespace.bind({
    sessionId: 's1',
    caller: 'main',
    interaction: 'interactive',
    signal: new AbortController().signal,
    onDispose: () => undefined,
    emitImage,
    ...run,
  }) as Record<string, (input?: unknown) => Promise<unknown>>;
  return { browser, notify, emitImage, namespace, members };
}

describe('edge browser namespace', () => {
  it('passes a value-free template and the originating operation signal separately from cancellation to the host', async () => {
    const operationSignal = new AbortController().signal;
    const { browser, members } = setup({ operationSignal });
    const input = { target: { selector: '#token' }, value: '{{ secret.TOKEN }}' };
    await members.fill!(input);
    expect(browser.fill).toHaveBeenCalledWith(input, expect.any(AbortSignal), operationSignal);
    const detached = setup({ background: true });
    await detached.members.fill!(input);
    expect(detached.browser.fill).toHaveBeenCalledWith(input, expect.any(AbortSignal), undefined);
  });
  it('is portable and refuses another session', () => {
    const { namespace } = setup();
    expect(namespace.portable).toBe(true);
    expect(() =>
      namespace.bind({ sessionId: 'other', signal: new AbortController().signal, onDispose: () => undefined }),
    ).toThrow(/another session/u);
  });

  it('passes only the closed target shapes and validated fields to the host', async () => {
    const { browser, members } = setup();
    await members.click!({ target: { role: 'button', name: 'Sign in' }, pageId: 'p1' });
    expect(browser.click).toHaveBeenCalledWith(
      { target: { role: 'button', name: 'Sign in' }, pageId: 'p1' },
      expect.any(AbortSignal),
    );
    await expect(members.click!({ target: { selector: 'a', text: 'b' } })).rejects.toThrow(/target must be/u);
    await expect(members.click!({ target: { xpath: '//a' } })).rejects.toThrow(/does not take/u);
    await expect(members.navigate!({ url: 'x'.repeat(2049) })).rejects.toThrow(/at most 2048/u);
    await expect(members.navigate!({ url: 'https://a.test', runId: 'r' })).rejects.toThrow(/does not take "runId"/u);
    await expect(members.pressKey!({ key: 'k'.repeat(33) })).rejects.toThrow(/at most 32/u);
    expect(browser.navigate).not.toHaveBeenCalled();
  });

  it('shows screenshots through emitImage and never returns the bytes', async () => {
    const { emitImage, members } = setup();
    const result = await members.screenshot!({ fullPage: true });
    expect(emitImage).toHaveBeenCalledWith({ data: 'iVBORw0KGgo=', mimeType: 'image/png' });
    expect(result).toEqual({ ...TAB, shown: true });
  });

  it('sends Live View and handoff links to the person only, and maps the handoff timeout', async () => {
    const { browser, notify, members } = setup();
    const view = await members.liveView!();
    const started = await members.handoff!({ instructions: 'Sign in to GitHub', timeoutMinutes: 5 });
    expect(JSON.stringify([view, started])).not.toContain(LINK);
    expect(started).toEqual({ handoffId: 'h1', sent: true, expiresAt: '2030-01-01T00:00:00.000Z' });
    expect(browser.handoff).toHaveBeenCalledWith(
      { instructions: 'Sign in to GitHub', timeoutMs: 300_000 },
      expect.any(AbortSignal),
    );
    expect(notify.mock.calls.map(([request]) => request.body).join('\n')).toContain(LINK);
    await expect(members.handoff!({ instructions: 'x', timeoutMinutes: 31 })).rejects.toThrow(/at most 30/u);
  });

  it('persists session-language notices and retains independent device copy and verbatim instructions', async () => {
    // Browser session and language are host contracts, so the session opens under a host scope.
    const hostScope = await PoServerScope.open('host');
    const scope = await PoServerScope.open('session', hostScope);
    const { browser } = setup();
    const notify = vi.fn();
    let locale: LocaleTag | undefined;
    let namespace: PoCodemodeNamespace | undefined;
    const chinese: Record<string, string> = {
      'browse.notice.liveViewTitle': '浏览器实时视图',
      'browse.notice.liveViewBody': '观看或接管：{url}',
      'browse.notice.handoffTitle': 'Po 需要你在浏览器中操作',
      'browse.notice.handoffBody': '{instructions}\n\n打开：{url}',
    };
    const registration = () => ({ mounted: true, dispose: vi.fn() });
    await scope.serve({
      platform: createNodePlatform(),
      host: {
        scope: 'session',
        context: { scope: 'session', sessionId: 's1', cwd: '/repo' },
        registerChannel: vi.fn(registration),
        registerMethod: vi.fn(registration),
        mounted: () => [],
        mountedChannels: () => [],
      } as unknown as PoServerHostService,
    });
    await scope.bind(PoHeadlessHost, {
      assertActive: vi.fn(),
      context: { sessionId: 's1', client: { notify } },
      registerHook: () => ({ dispose: vi.fn() }),
      registerTool: () => ({ dispose: vi.fn() }),
      registerToolRestriction: () => ({ dispose: vi.fn() }),
      registerActivity: () => ({ dispose: vi.fn() }),
      registerCommand: () => ({ dispose: vi.fn() }),
      registerResource: () => ({ dispose: vi.fn() }),
    } as unknown as PoHeadlessHostService);
    await hostScope.bind(PO_BROWSER_SESSION_CONTRACT, browser);
    await scope.bind(PO_CODEMODE_CONTRACT, {
      register(_source: string, value: PoCodemodeNamespace) {
        namespace = value;
        return { dispose: vi.fn() };
      },
      list: () => [],
      registerScripts: () => ({ dispose: vi.fn() }),
      listScripts: () => [],
      subscribe: () => () => undefined,
    });
    await hostScope.bind(PO_LANG_CONTRACT, {
      locales: () => ['zh-CN'],
      register: () => () => undefined,
      t: (selected, key, fallback, vars) =>
        formatMessage(selected === 'zh-CN' ? (chinese[key] ?? fallback) : fallback, vars),
    });
    await scope.bind(PO_PERSON_LOCALE_CONTRACT, { read: () => locale });
    try {
      await scope.install([edgeBrowsePlugin]);
      await vi.waitFor(() => expect(namespace).toBeDefined());
      const members = namespace!.bind({
        sessionId: 's1',
        caller: 'main',
        interaction: 'interactive',
        signal: new AbortController().signal,
        onDispose: () => undefined,
      }) as Record<string, (input?: unknown) => Promise<unknown>>;
      const instructions = 'Sign in: 原文 {url} https://provider.test/';
      for (locale of [undefined, 'en', 'zh-CN', 'en']) {
        await members.liveView!();
        const view = notify.mock.lastCall![0];
        expect(view.title).toBe(
          locale === 'zh-CN' ? chinese['browse.notice.liveViewTitle'] : 'Live view of the browser',
        );
        expect(view.body).toBe(`${locale === 'zh-CN' ? '观看或接管：' : 'Watch or take over: '}${LINK}`);
        await members.handoff!({ instructions });
        const notice = notify.mock.lastCall![0];
        expect(notice.title).toBe(
          locale === 'zh-CN' ? chinese['browse.notice.handoffTitle'] : 'Po needs you in the browser',
        );
        expect(notice.body).toBe(`${instructions}\n\n${locale === 'zh-CN' ? '打开：' : 'Open: '}${LINK}`);
        expect(notice.localization.body.vars).toEqual({ instructions, url: LINK });
        expect(notice.localization.body.fallback).toBe('{instructions}\n\nOpen: {url}');
        expect(notice.ref).toEqual({ kind: 'browse-handoff', id: 'h1' });
        expect(notice.attention).toBe(true);
      }
    } finally {
      await scope.dispose();
      await hostScope.dispose();
    }
  });

  it('refuses Live View and handoff for a child or an unattended run', async () => {
    for (const run of [{ caller: 'child' as const }, { interaction: 'unattended' as const }, { caller: undefined }]) {
      const { browser, notify, members } = setup(run);
      await expect(members.liveView!()).rejects.toThrow(/main agent with the person present/u);
      await expect(members.handoff!({ instructions: 'Sign in' })).rejects.toThrow(/main agent/u);
      expect(browser.liveView).not.toHaveBeenCalled();
      expect(notify).not.toHaveBeenCalled();
    }
  });

  it('closes the whole browser for closeOwnedPages and stops after the run is aborted', async () => {
    const controller = new AbortController();
    const { browser, members } = setup({ signal: controller.signal });
    await members.closeOwnedPages!();
    expect(browser.close).toHaveBeenCalled();
    controller.abort(new Error('done'));
    await expect(members.listPages!()).rejects.toThrow('done');
  });
});

it('interrupts an unresponsive live view and never notifies after disposal', async () => {
  const controller = new AbortController();
  const { members, browser, notify } = setup({ signal: controller.signal });
  let finish!: () => void;
  browser.liveView.mockImplementationOnce(
    () =>
      new Promise((resolve) => {
        finish = () => resolve({ url: LINK, expiresAt: 'later' });
      }),
  );
  const result = members.liveView!();
  controller.abort(new Error('run ended'));
  await expect(result).rejects.toThrow('run ended');
  finish();
  await Promise.resolve();
  expect(browser.liveView).toHaveBeenCalledOnce();
  expect(notify).not.toHaveBeenCalled();
});

it('matches the discovery contract', () => {
  assertCodemodeContract({
    namespace: setup().namespace,
    run: { sessionId: 's1', signal: new AbortController().signal, onDispose: () => undefined },
  });
});
