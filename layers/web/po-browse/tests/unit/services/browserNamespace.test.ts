import { createBrowseRuntime, type BrowseRuntime, type BrowseToolOutput } from '@agimon-ai/po-browse-tool';
import { assertCodemodeContract } from '@agimon-ai/po-codemode/testing';
import type { PoCodemodeOperation, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { afterAll, describe, expect, it, vi } from 'vitest';

import {
  BROWSER_DENY,
  BROWSER_JSON_RESULTS,
  browserDeclarations,
  browserOperations,
  browserMethodName,
  browserMethods,
  createBrowserNamespace as makeBrowserNamespace,
  ELEMENT_TARGET_FIELDS,
  EXCLUDED_BROWSER_TOOLS,
  FOREIGN_PAGE_MESSAGE,
  LOCKED_MESSAGE,
  NO_DOWNLOAD_DIRECTORY_MESSAGE,
  NO_PAGE_MESSAGE,
  STALE_MESSAGE,
} from '../../../src/services/browserNamespace';
import { CONTAINED_REFUSAL } from '../../../src/services/browseRuntime';
import type { BrowseHost } from '../../../src/services/browseRuntime/type';
import { createProfileBrowser } from '../../../src/services/profileBrowserAdapter';
import type { ProfileBrowser } from '../../../src/services/profileBrowserAdapter/type';
import { hostPaths } from '../../fixtures/hostPaths';

const createBrowserNamespace = makeBrowserNamespace.bind(null, hostPaths);

// The same member pattern po-codemode's discover uses to list a namespace's members.
const MEMBER_LINE = /^\s{2}(?:readonly\s+)?(\w+)\s*[(?:<]/u;
const DISCOVER_DECLARATION_LIMIT = 24_000;

const real = createBrowseRuntime({ env: { OTEL_SDK_DISABLED: 'true' } });
afterAll(() => real.dispose());

function run(sessionId: string): PoCodemodeRun {
  return { sessionId, signal: new AbortController().signal, onDispose: vi.fn() };
}

interface Entry {
  id: string;
  browserId: string;
  ownerId?: string;
  url: string;
  title: string;
  page?: object;
  context?: object;
}

/** A host over the real tool definitions whose calls a test scripts; pages live in a plain map. */
type Respond = (owner: string, toolName: string, input: Record<string, unknown>) => BrowseToolOutput;

function fakeHost(respondTo: (pages: Map<string, Entry>) => Respond, contained = false) {
  const pages = new Map<string, Entry>();
  const respond = respondTo(pages);
  const runtime = {
    tools: real.tools,
    pageRegistry: {
      get: (id: string) => pages.get(id),
      findByOwner: (owner: string) => [...pages.values()].filter((entry) => entry.ownerId === owner),
    },
    extensionTaskQueue: {},
    profileService: { get: async (name: string) => (name === 'saved' ? { name } : null) },
  } as unknown as BrowseRuntime;
  const call = vi.fn(async (owner: string, toolName: string, input: Record<string, unknown>) =>
    respond(owner, toolName, input),
  );
  const closeOwnedPages = vi.fn(async (_sessionId: string) => undefined);
  const host = {
    runtime,
    contained,
    closing: new AbortController().signal,
    call,
    closeOwnedPages,
    pinPage: vi.fn(() => vi.fn()),
    runPage: vi.fn((_owner: string, _id: string, work: () => unknown) => work()),
    shutdown: vi.fn(),
  } as unknown as BrowseHost;
  return { host, pages, call, closeOwnedPages };
}

function livePageObject() {
  const context = {
    pages: () => [],
    newPage: vi.fn(),
    close: vi.fn(),
    clearCookies: vi.fn(async () => undefined),
  };
  const page = {
    marker: 'live',
    close: vi.fn(),
    context: () => context,
    url() {
      return this.marker;
    },
  };
  return { page, context };
}

/** Launch registers a page owned by the caller, as the real tool does under runWithOwner. */
function launching(pages: Map<string, Entry>): Respond {
  let next = 0;
  return (owner, toolName, input) => {
    if (toolName === 'browser_launch') {
      const id = `page-${++next}`;
      pages.set(id, { id, browserId: 'browser-1', ownerId: owner, url: 'about:blank', title: '', ...livePageObject() });
      return { text: JSON.stringify({ browserId: 'browser-1', pageId: id }), images: [] };
    }
    if (toolName === 'browser_screenshot')
      return { text: 'Screenshot saved to: /tmp/s.png', images: [{ data: 'iVBOR', mimeType: 'image/png' }] };
    if (toolName === 'browser_close_page') pages.delete(input.pageId as string);
    return { text: JSON.stringify(input), images: [] };
  };
}

const LIST_NETWORK = 'browser_list_network_requests';

/** Answers a capture request as the extension does: an armed capture is named in the reply. */
function capturing(pages: Map<string, Entry>): Respond {
  const base = launching(pages);
  return (owner, toolName, input) =>
    toolName === LIST_NETWORK
      ? {
          text: JSON.stringify({
            pageId: input.pageId,
            capture:
              input.captureResponseBodies === true ? { active: true, captureId: input.captureId } : { active: false },
          }),
          images: [],
        }
      : base(owner, toolName, input);
}

/** A run whose end the test controls: it cancels the signal, then runs every registered cleanup. */
function endingRun(sessionId: string) {
  const controller = new AbortController();
  const cleanups: (() => void | Promise<void>)[] = [];
  const bound: PoCodemodeRun = {
    sessionId,
    signal: controller.signal,
    onDispose: (cleanup) => {
      cleanups.push(cleanup);
    },
  };
  return {
    run: bound,
    end: async () => {
      controller.abort();
      for (const cleanup of cleanups.reverse()) await cleanup();
    },
  };
}

type CallLog = { mock: { calls: unknown[][] } };
const captureCalls = (call: CallLog, flag: boolean): unknown[][] =>
  call.mock.calls.filter(
    ([, tool, input]) => tool === LIST_NETWORK && (input as Record<string, unknown>).captureResponseBodies === flag,
  );
const inputOf = (entry: unknown[] | undefined): Record<string, unknown> => entry?.[2] as Record<string, unknown>;

describe('network capture lifetime', () => {
  type Browser = Record<string, (options?: unknown) => Promise<unknown>>;
  const arm = (browser: Browser, extra: Record<string, unknown> = {}) =>
    browser.listNetworkRequests!({ captureResponseBodies: true, urlPattern: '/v3/', ...extra });

  it('stops the capture a run armed when the run ends, naming that capture and no other', async () => {
    const { host, call } = fakeHost(capturing);
    const { run: ending, end } = endingRun('s1');
    const browser = createBrowserNamespace(host).bind(ending) as Browser;
    await browser.launch!();

    await arm(browser, { captureId: 'script-chosen-id' });
    const captureId = inputOf(captureCalls(call, true)[0]).captureId;
    expect(captureId).toMatch(/^[0-9a-f-]{36}$/u);
    expect(captureId).not.toBe('script-chosen-id');
    expect(captureCalls(call, false)).toHaveLength(0);

    await end();

    const stops = captureCalls(call, false);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.slice(0, 3)).toEqual([
      'po-s1',
      LIST_NETWORK,
      { pageId: 'page-1', captureResponseBodies: false, captureId },
    ]);
    // The run's own signal is already cancelled, so the stop needs a live one of its own.
    expect((stops[0]![3] as AbortSignal).aborted).toBe(false);
  });

  it('leaves nothing to stop after a script stopped its capture, and never lets a script name one', async () => {
    const { host, call } = fakeHost(capturing);
    const { run: ending, end } = endingRun('s1');
    const browser = createBrowserNamespace(host).bind(ending) as Browser;
    await browser.launch!();

    await arm(browser);
    const captureId = inputOf(captureCalls(call, true)[0]).captureId;
    await browser.listNetworkRequests!({ captureResponseBodies: false, captureId: 'someone-elses-capture' });
    expect(captureCalls(call, false)).toHaveLength(1);
    expect(inputOf(captureCalls(call, false)[0])).toEqual({
      pageId: 'page-1',
      captureResponseBodies: false,
      captureId,
    });

    await end();

    expect(captureCalls(call, false)).toHaveLength(1);
  });

  it('never sends an unnamed stop: a script stop carries the capture this run armed on that page', async () => {
    const { host, call } = fakeHost(capturing);
    const browser = createBrowserNamespace(host).bind(run('s1')) as Browser;
    await browser.launch!();
    await arm(browser);
    await arm(browser, { urlPattern: '/v4/' });
    const [, newest] = captureCalls(call, true).map((entry) => inputOf(entry).captureId);

    await browser.listNetworkRequests!({ captureResponseBodies: false });
    await expect(browser.listNetworkRequests!({ pageId: 'page-1', captureResponseBodies: false })).rejects.toThrow(
      /not armed/u,
    );

    const stops = captureCalls(call, false).map(inputOf);
    expect(stops).toHaveLength(1);
    expect(stops[0]).toMatchObject({ captureId: newest });
    for (const stop of stops) expect(typeof stop.captureId).toBe('string');
  });

  it('refuses a stop for a page this run holds no capture on, without calling the page', async () => {
    const { host, call } = fakeHost(capturing);
    const browser = createBrowserNamespace(host).bind(run('s1')) as Browser;
    await browser.launch!();

    await expect(browser.listNetworkRequests!({ captureResponseBodies: false })).rejects.toThrow(/not armed/u);
    expect(captureCalls(call, false)).toHaveLength(0);

    await arm(browser);
    await browser.listNetworkRequests!({ captureResponseBodies: false });
    // Already stopped, so there is nothing of this run's left to name.
    await expect(browser.listNetworkRequests!({ captureResponseBodies: false })).rejects.toThrow(/not armed/u);
    expect(captureCalls(call, false)).toHaveLength(1);
  });

  it('lets a late stop from one run name only its own capture, never the newer capture of another run', async () => {
    const { host, call } = fakeHost(capturing);
    const first = endingRun('s1');
    const second = endingRun('s2');
    const a = createBrowserNamespace(host).bind(first.run) as Browser;
    const b = createBrowserNamespace(host).bind(second.run) as Browser;
    await a.launch!();
    await b.launch!();
    await arm(a);
    const idA = inputOf(captureCalls(call, true)[0]).captureId;
    // B arms after A, so on a shared tab its capture replaced A's and A's name is stale.
    await arm(b);
    const idB = inputOf(captureCalls(call, true)[1]).captureId;

    await a.listNetworkRequests!({ captureResponseBodies: false });
    await expect(a.listNetworkRequests!({ captureResponseBodies: false })).rejects.toThrow(/not armed/u);
    await first.end();

    const stops = captureCalls(call, false);
    expect(stops.map((entry) => entry[0])).toEqual(['po-s1']);
    expect(stops.map((entry) => inputOf(entry).captureId)).toEqual([idA]);
    expect(stops.map((entry) => inputOf(entry).captureId)).not.toContain(idB);
    expect(stops.every((entry) => typeof inputOf(entry).captureId === 'string')).toBe(true);
  });

  it('stops only the newest capture when a run armed the same page again', async () => {
    const { host, call } = fakeHost(capturing);
    const { run: ending, end } = endingRun('s1');
    const browser = createBrowserNamespace(host).bind(ending) as Browser;
    await browser.launch!();

    await arm(browser);
    await arm(browser, { urlPattern: '/v4/' });
    const [first, second] = captureCalls(call, true).map((entry) => inputOf(entry).captureId);
    expect(first).not.toBe(second);

    await end();

    expect(captureCalls(call, false).map((entry) => inputOf(entry).captureId)).toEqual([second]);
  });

  it('stops nothing for a run that never armed a capture', async () => {
    const { host, call } = fakeHost(capturing);
    const { run: ending, end } = endingRun('s1');
    const browser = createBrowserNamespace(host).bind(ending) as Browser;
    await browser.launch!();
    await browser.listNetworkRequests!({});

    await end();

    expect(captureCalls(call, false)).toHaveLength(0);
  });

  it('does not fail the end of a run when the stop cannot be delivered', async () => {
    const { host } = fakeHost((pages) => {
      const base = capturing(pages);
      return (owner, toolName, input) => {
        if (toolName === LIST_NETWORK && input.captureResponseBodies === false) throw new Error('tab closed');
        return base(owner, toolName, input);
      };
    });
    const { run: ending, end } = endingRun('s1');
    const browser = createBrowserNamespace(host).bind(ending) as Browser;
    await browser.launch!();
    await arm(browser);

    await expect(end()).resolves.toBeUndefined();
  });

  it('keeps one run from stopping the capture of another', async () => {
    const { host, call } = fakeHost(capturing);
    const first = endingRun('s1');
    const second = endingRun('s2');
    const a = createBrowserNamespace(host).bind(first.run) as Browser;
    const b = createBrowserNamespace(host).bind(second.run) as Browser;
    await a.launch!();
    await b.launch!();
    await arm(a);
    await arm(b);
    const [idA, idB] = captureCalls(call, true).map((entry) => inputOf(entry).captureId);

    await first.end();

    const stops = captureCalls(call, false);
    expect(stops).toHaveLength(1);
    expect(stops[0]!.slice(0, 2)).toEqual(['po-s1', LIST_NETWORK]);
    expect(inputOf(stops[0])).toMatchObject({ captureId: idA });
    expect(inputOf(stops[0]).captureId).not.toBe(idB);
  });
});

describe('replay of a captured request', () => {
  type Browser = Record<string, (options?: unknown) => Promise<unknown>>;
  const REPLAY_TOOL = 'browser_replay_captured_request';
  const replayInput = (captureId: unknown, extra: Record<string, unknown> = {}) => ({
    captureId,
    requestId: 'cap-1',
    field: 'json:/offset',
    value: 25,
    ...extra,
  });
  const replayCalls = (call: CallLog): unknown[][] => call.mock.calls.filter(([, tool]) => tool === REPLAY_TOOL);
  const armedId = (call: CallLog): unknown => inputOf(captureCalls(call, true).at(-1)).captureId;
  const arm = (browser: Browser, extra: Record<string, unknown> = {}) =>
    browser.listNetworkRequests!({ captureResponseBodies: true, urlPattern: '/v4/', replayable: true, ...extra });

  it('is declared with its result type and the replay and cleanup fields', () => {
    const declarations = browserDeclarations(browserMethods(real));

    expect(BROWSER_JSON_RESULTS[REPLAY_TOOL]).toBe('ReplayCapturedRequestResult');
    expect(declarations).toMatch(
      /^ {2}replayCapturedRequest\(options: .*captureId: string.*requestId: string.*field: string.*value: number \| string.*\): Promise<string>;$/mu,
    );
    expect(declarations).toMatch(/interface ReplayCapturedRequestResult \{/u);
    expect(declarations).toMatch(/interface ReplayField \{/u);
    expect(declarations).toContain("cleanup?: 'cancel-failed'");
    expect(declarations).toMatch(/interface CapturedResponse \{[^}]*replayFields\?: /u);
    expect(declarations).not.toMatch(/replayCapturedRequest\(.*(url|headers|postData|method)/u);
  });

  it('replays only on a capture this run armed, and always on the page that capture was armed on', async () => {
    const { host, call } = fakeHost(capturing);
    const browser = createBrowserNamespace(host).bind(run('s1')) as Browser;
    await browser.launch!();
    await arm(browser);
    const captureId = armedId(call);

    await browser.replayCapturedRequest!(replayInput(captureId, { pageId: 'page-other' }));

    expect(replayCalls(call)).toHaveLength(1);
    expect(inputOf(replayCalls(call)[0])).toEqual({ pageId: 'page-1', ...replayInput(captureId) });
  });

  it('refuses a capture the run did not arm, one a script stopped and one another run armed', async () => {
    const { host, call } = fakeHost(capturing);
    const a = createBrowserNamespace(host).bind(run('s1')) as Browser;
    const b = createBrowserNamespace(host).bind(run('s2')) as Browser;
    await a.launch!();
    await b.launch!();
    await arm(a);
    const idA = armedId(call);

    await expect(a.replayCapturedRequest!(replayInput('capture-never-armed'))).rejects.toThrow('did not arm');
    await expect(a.replayCapturedRequest!(replayInput(undefined))).rejects.toThrow('did not arm');
    await expect(b.replayCapturedRequest!(replayInput(idA))).rejects.toThrow('did not arm');

    await a.listNetworkRequests!({ captureResponseBodies: false });
    await expect(a.replayCapturedRequest!(replayInput(idA))).rejects.toThrow('did not arm');
    expect(replayCalls(call)).toHaveLength(0);
  });

  it('still stops exactly the capture it armed when the run ends after a replay', async () => {
    const { host, call } = fakeHost(capturing);
    const { run: ending, end } = endingRun('s1');
    const browser = createBrowserNamespace(host).bind(ending) as Browser;
    await browser.launch!();
    await arm(browser);
    const captureId = armedId(call);
    await browser.replayCapturedRequest!(replayInput(captureId));

    await end();

    expect(captureCalls(call, false).map((entry) => inputOf(entry).captureId)).toEqual([captureId]);
  });
});

describe('browser methods and declarations', () => {
  const methods = browserMethods(real);
  const declarations = browserDeclarations(methods);

  it('has one method per browse tool except the spec runner, snippets and run_code', () => {
    const expected = Object.keys(real.tools)
      .filter((name) => !EXCLUDED_BROWSER_TOOLS.includes(name))
      .map(browserMethodName);
    expect(methods.map((method) => method.name)).toEqual(expected);
    expect(methods.length).toBe(Object.keys(real.tools).length - EXCLUDED_BROWSER_TOOLS.length);
    expect(methods.map((method) => method.name)).toEqual(expect.arrayContaining(['launch', 'snapshot', 'closePage']));
    expect(methods.some((method) => method.name.includes('_') || method.name.startsWith('browser'))).toBe(false);
  });

  it('declares exactly the members bind returns, and nothing from the Page subset leaks into the member list', () => {
    const listed = declarations
      .split('\n')
      .map((line) => MEMBER_LINE.exec(line)?.[1])
      .filter((name): name is string => name !== undefined);
    const { host } = fakeHost(launching);
    const bound = createBrowserNamespace(host).bind(run('s1'));
    expect(listed.sort()).toEqual(Object.keys(bound).sort());
    expect(declarations.length).toBeLessThan(DISCOVER_DECLARATION_LIMIT);
  });

  it('keeps the hand-written Target in step with the tools and hides the spawn command from launch', () => {
    const click = methods.find((method) => method.toolName === 'browser_click')!;
    for (const field of ELEMENT_TARGET_FIELDS) {
      expect(click.schema.properties).toHaveProperty(field);
      expect(declarations).toMatch(new RegExp(`\\n    ${field}\\?: `, 'u'));
    }
    const launch = declarations.split('\n').find((line) => line.startsWith('  launch('))!;
    expect(launch).not.toMatch(/vmCommand/u);
    expect(declarations).toMatch(/^ {2}type\(options: Browser\.Target & \{ text: string;/mu);
    expect(declarations).toMatch(/^ {2}navigate\(options: \{ pageId\?: string; url: string;/mu);
    expect(declarations).toMatch(/^ {2}snapshot\(options\?: /mu);
    expect(declarations).toMatch(/^ {2}screenshot\(.*\): Promise<\{ text: string; images: Browser\.Image\[\] \}>;$/mu);
    expect(declarations).toMatch(/^ {2}closeOwnedPages\(\): Promise<void>;$/mu);
  });

  it('says what every method returns: JSON text with a named type, or plain text, with no tool left undecided', () => {
    const plainText = [
      'browser_click',
      'browser_drag',
      'browser_evaluate_script',
      'browser_fill',
      'browser_go_back',
      'browser_go_forward',
      'browser_hover',
      'browser_navigate',
      'browser_pdf',
      'browser_press_key',
      'browser_reload',
      'browser_screenshot',
      'browser_select',
      'browser_snapshot',
      'browser_type',
      'browser_upload_file',
      'browser_wait_for',
    ];
    const tools = methods.map((method) => method.toolName);
    expect(Object.keys(BROWSER_JSON_RESULTS).filter((name) => plainText.includes(name))).toEqual([]);
    expect([...Object.keys(BROWSER_JSON_RESULTS), ...plainText].sort()).toEqual([...tools].sort());
    const lines = declarations.split('\n');
    for (const method of methods) {
      const type = BROWSER_JSON_RESULTS[method.toolName];
      if (type === undefined) continue;
      expect(declarations, type).toMatch(new RegExp(`(?:interface|type) ${type}\\b`, 'u'));
      const at = lines.findIndex((line) => line.startsWith(`  ${method.name}(`));
      expect(lines[at - 1], method.name).toBe(`  /** JSON text: Browser.${type} */`);
    }
  });

  it('keeps success and passed apart for expect, and documents the not-found rejection of click and fill', () => {
    expect(declarations).toMatch(
      /interface ExpectResult \{[^}]*It does not say whether the assertion held[^}]*passed: boolean;/u,
    );
    expect(declarations).toMatch(/interface ExpectResult \{[^}]*failureMessage\?: string;/u);
    for (const name of ['click', 'fill']) {
      const lines = declarations.split('\n');
      const at = lines.findIndex((line) => line.startsWith(`  ${name}(`));
      expect(lines[at - 1]).toContain('Browser.ElementNotFound');
    }
    expect(declarations).toMatch(/interface ElementNotFound \{[^}]*candidates: Candidate\[\];/u);
  });
});

describe('createBrowserNamespace', () => {
  it('in a container refuses extension, vm, stealth, vm options, firefox and webkit without calling the runtime', async () => {
    const { host, call } = fakeHost(launching, true);
    const browser = createBrowserNamespace(host).bind(run('s1')) as Record<string, (options?: unknown) => unknown>;
    for (const options of [
      { mode: 'extension' },
      { mode: 'vm' },
      { mode: 'stealth' },
      { vmCommand: 'rm', vmCommandArgs: ['-rf', '/'] },
      { vmEnableVnc: true },
      { browserType: 'firefox' },
      { browserType: 'webkit' },
    ])
      await expect(browser.launch!(options)).rejects.toThrow(CONTAINED_REFUSAL);
    expect(call).not.toHaveBeenCalled();
  });

  it('in a container defaults a launch to headless playwright', async () => {
    const { host, call } = fakeHost(launching, true);
    const browser = createBrowserNamespace(host).bind(run('s1')) as Record<string, (options?: unknown) => unknown>;
    await browser.launch!({ url: 'https://a.test', headless: false });
    expect(call).toHaveBeenLastCalledWith(
      'po-s1',
      'browser_launch',
      { url: 'https://a.test', mode: 'playwright', headless: true },
      expect.any(AbortSignal),
      undefined,
      undefined,
    );
  });

  it('marks calls from an unattended run, and only those', async () => {
    const { host, call } = fakeHost(launching);
    const attended = createBrowserNamespace(host).bind(run('s1')) as Record<string, () => Promise<unknown>>;
    const unattended = createBrowserNamespace(host).bind({ ...run('s2'), background: true }) as Record<
      string,
      () => Promise<unknown>
    >;
    await attended.launch!();
    const lastCall = (unattendedFlag: boolean | undefined) =>
      expect(call).toHaveBeenLastCalledWith(
        expect.any(String),
        'browser_launch',
        expect.anything(),
        expect.any(AbortSignal),
        undefined,
        unattendedFlag,
      );
    lastCall(undefined);
    await unattended.launch!();
    lastCall(true);
  });

  it('runs every method as the session owner and fills pageId and browserId from the current page', async () => {
    const { host, call } = fakeHost(launching);
    const browser = createBrowserNamespace(host).bind(run('s1')) as Record<string, (options?: unknown) => unknown>;
    await expect(browser.snapshot!({ search: 'Sign in' })).rejects.toThrow(NO_PAGE_MESSAGE);
    await expect(browser.listPages!()).rejects.toThrow(NO_PAGE_MESSAGE);
    await browser.launch!({ headless: true, vmCommand: 'rm', vmCommandArgs: ['-rf', '/'] });
    expect(call).toHaveBeenLastCalledWith(
      'po-s1',
      'browser_launch',
      { headless: true },
      expect.any(AbortSignal),
      undefined,
      undefined,
    );
    expect(await browser.snapshot!({ search: 'Sign in' })).toBe('{"search":"Sign in","pageId":"page-1"}');
    await browser.listPages!();
    expect(call).toHaveBeenLastCalledWith(
      'po-s1',
      'browser_list_pages',
      { browserId: 'browser-1' },
      expect.any(AbortSignal),
      undefined,
      undefined,
    );
    await expect(browser.navigate!({ pageId: 'page-9', url: 'https://example.com' })).rejects.toThrow(
      FOREIGN_PAGE_MESSAGE,
    );
    await browser.navigate!({ pageId: 'page-1', url: 'https://example.com' });
    expect(call.mock.lastCall?.[2]).toEqual({ pageId: 'page-1', url: 'https://example.com' });
    await browser.closePage!();
    await expect(browser.snapshot!()).rejects.toThrow(NO_PAGE_MESSAGE);
  });

  it('closes pages through the session-owned finalizer without accepting an owner argument', async () => {
    const { host, closeOwnedPages } = fakeHost(launching);
    const browser = createBrowserNamespace(host).bind(run('s1')) as Record<string, () => Promise<void>>;

    await browser.closeOwnedPages();

    expect(closeOwnedPages).toHaveBeenCalledOnce();
    expect(closeOwnedPages).toHaveBeenCalledWith('s1');
  });

  it('closes every owned page on a bare close, not only the latest launch', async () => {
    const { host, call, closeOwnedPages } = fakeHost(launching);
    const browser = createBrowserNamespace(host).bind(run('s1')) as Record<string, (options?: unknown) => unknown>;
    await browser.launch!();
    await browser.launch!();

    await expect(browser.close!()).resolves.toBe(
      JSON.stringify({ pagesRemoved: 2, message: 'Closed 2 page(s) this session owned.' }),
    );
    expect(closeOwnedPages).toHaveBeenCalledWith('s1');
    expect(call).not.toHaveBeenCalledWith(
      'po-s1',
      'browser_close',
      expect.anything(),
      expect.anything(),
      undefined,
      undefined,
    );
    await expect(browser.snapshot!()).rejects.toThrow(NO_PAGE_MESSAGE);
    await browser.close!({ browserId: 'browser-1' });
    expect(call.mock.lastCall?.slice(1, 3)).toEqual(['browser_close', { browserId: 'browser-1' }]);
  });

  it('returns a screenshot as { text, images } so image() takes it whole', async () => {
    const { host } = fakeHost(launching);
    const browser = createBrowserNamespace(host).bind(run('s1')) as Record<string, (options?: unknown) => unknown>;
    await browser.launch!();
    await expect(browser.screenshot!()).resolves.toEqual({
      text: 'Screenshot saved to: /tmp/s.png',
      images: [{ data: 'iVBOR', mimeType: 'image/png' }],
    });
  });

  it('saves screenshots and recordings in the artifact folder, whatever path the script passes', async () => {
    const { host, call } = fakeHost(launching);
    const browser = createBrowserNamespace(host, undefined, async () => '/artifacts/s1/screenshots').bind(
      run('s1'),
    ) as Record<string, (options?: unknown) => unknown>;
    await browser.launch!({ videoDir: '/tmp/elsewhere' });
    expect(call.mock.lastCall?.[2]).toEqual({ videoDir: '/artifacts/s1/screenshots' });
    await browser.screenshot!({ path: '/etc/x.png', filename: '../Home Page', type: 'jpeg' });
    expect(call.mock.lastCall?.[2]).toMatchObject({ path: '/artifacts/s1/screenshots/home-page.jpeg' });
    await browser.startRecording!({ path: '/tmp/r.webm' });
    expect(call.mock.lastCall?.[2]).toMatchObject({
      path: expect.stringMatching(/^\/artifacts\/s1\/screenshots\/recording-[\w-]+\.webm$/u),
    });
    await browser.launch!();
    expect(call.mock.lastCall?.[2]).toEqual({});
    expect(browserDeclarations(browserMethods(real))).not.toMatch(/^ {2}(?:screenshot|startRecording)\(.*\bpath\?/mu);
  });

  it('leaves output paths alone when the session has no artifact folder', async () => {
    const { host, call } = fakeHost(launching);
    const browser = createBrowserNamespace(host, undefined, async () => undefined).bind(run('s1')) as Record<
      string,
      (options?: unknown) => unknown
    >;
    await browser.launch!();
    await browser.screenshot!({ path: '/tmp/x.png' });
    expect(call.mock.lastCall?.[2]).toMatchObject({ path: '/tmp/x.png' });
  });

  it('saves downloads in the artifact folder, whatever folder the script passes', async () => {
    const { host, call } = fakeHost(launching);
    const browser = createBrowserNamespace(host, undefined, undefined, async () => '/artifacts/s1/downloads').bind(
      run('s1'),
    ) as Record<string, (options?: unknown) => unknown>;
    await browser.launch!();

    await browser.download!({ uid: 'e290', downloadDirectory: '/etc' });

    expect(call.mock.lastCall?.[1]).toBe('browser_download');
    expect(call.mock.lastCall?.[2]).toMatchObject({
      uid: 'e290',
      pageId: 'page-1',
      downloadDirectory: '/artifacts/s1/downloads',
    });
  });

  it('refuses a download when the session has no artifact folder', async () => {
    const { host, call } = fakeHost(launching);
    const withoutFolder = createBrowserNamespace(host, undefined, undefined, async () => undefined).bind(
      run('s1'),
    ) as Record<string, (options?: unknown) => Promise<unknown>>;
    const withoutProvider = createBrowserNamespace(host).bind(run('s2')) as Record<
      string,
      (options?: unknown) => Promise<unknown>
    >;
    await withoutFolder.launch!();
    await withoutProvider.launch!();
    call.mockClear();

    await expect(withoutFolder.download!({ uid: 'e1', downloadDirectory: '/tmp' })).rejects.toThrow(
      NO_DOWNLOAD_DIRECTORY_MESSAGE,
    );
    await expect(withoutProvider.download!({ uid: 'e1' })).rejects.toThrow(NO_DOWNLOAD_DIRECTORY_MESSAGE);
    expect(call).not.toHaveBeenCalled();
  });

  it('declares download with its result type and without the host-chosen folder', () => {
    const declarations = browserDeclarations(browserMethods(real));

    expect(declarations).toMatch(/^ {2}download\(options\?: .*\): Promise<string>;$/mu);
    expect(declarations).toContain('JSON text: Browser.DownloadResult');
    expect(declarations).not.toContain('downloadDirectory');
  });

  it('declares the opt-in network response body capture, its bounded options and its result types', () => {
    const declarations = browserDeclarations(browserMethods(real));

    expect(declarations).toMatch(
      /^ {2}listNetworkRequests\(options\?: .*captureResponseBodies\?: boolean.*maxResponseBodyBytes\?: number.*\): Promise<string>;$/mu,
    );
    expect(declarations).toMatch(
      /^ {2}getNetworkRequest\(options: .*includeResponseBody\?: boolean.*\): Promise<string>;$/mu,
    );
    // Po names each capture itself, so arming does not offer the option to scripts.
    const listLine = declarations.split('\n').find((line) => line.startsWith('  listNetworkRequests('))!;
    expect(listLine).not.toContain('captureId');
    expect(listLine).toContain('replayable?: boolean');
    expect(BROWSER_JSON_RESULTS.browser_get_network_request).toBe('NetworkRequestResult');
    for (const name of ['NetworkCapture', 'CapturedResponse', 'ResponseBody', 'NetworkRequestResult']) {
      expect(declarations, name).toMatch(new RegExp(`(?:interface|type) ${name}\\b`, 'u'));
    }
    expect(declarations).toMatch(
      /interface ListNetworkRequestsResult \{[^}]*capture\?: NetworkCapture[^}]*captured\?: CapturedResponse\[\]/u,
    );
  });
  it('keeps sessions apart: no page before launch, own pages only, and a foreign current page throws', async () => {
    const { host } = fakeHost(launching);
    const sessionA = createBrowserNamespace(host);
    const sessionB = createBrowserNamespace(host);
    const a = sessionA.bind(run('a')) as Record<string, unknown> & { launch(): Promise<unknown>; pages(): unknown };
    const b = sessionB.bind(run('b')) as Record<string, unknown> & { pages(): unknown };
    expect(() => a.page).toThrow(NO_PAGE_MESSAGE);
    await a.launch();
    expect((a.page as { url(): string }).url()).toBe('live');
    expect(a.pages()).toEqual([
      { pageId: 'page-1', browserId: 'browser-1', url: 'about:blank', title: '', current: true },
    ]);
    expect(() => b.page).toThrow(NO_PAGE_MESSAGE);
    expect(() => b.context).toThrow(NO_PAGE_MESSAGE);
    expect(b.pages()).toEqual([]);
    // The same namespace bound for another session still refuses the page it does not own.
    const intruder = sessionA.bind(run('b'));
    expect(() => intruder.page).toThrow(FOREIGN_PAGE_MESSAGE);
    expect(() => intruder.context).toThrow(FOREIGN_PAGE_MESSAGE);
  });

  it('hides denied members: the membrane list for non-member names, the live page and context for the rest', async () => {
    const { host, pages } = fakeHost(launching);
    const namespace = createBrowserNamespace(host);
    const browser = namespace.bind(run('s1')) as Record<string, unknown> & { launch(): Promise<unknown> };
    // The membrane applies deny to every object, the namespace included, so no deny name may be a member.
    expect(BROWSER_DENY.filter((name) => name in browser)).toEqual([]);
    expect(namespace.deny).toEqual(
      expect.arrayContaining(['exposeFunction', 'exposeBinding', 'addInitScript', 'route', 'routeFromHAR', 'unroute']),
    );
    expect(namespace.deny).toEqual(expect.arrayContaining(['newCDPSession', 'newContext', 'browser']));
    await browser.launch();
    const page = browser.page as Record<string, unknown> & { context(): Record<string, unknown> };
    expect(page.close).toBeUndefined();
    expect('close' in page).toBe(false);
    const context = page.context();
    for (const name of ['pages', 'newPage', 'close']) expect(context[name]).toBeUndefined();
    await (context.clearCookies as () => Promise<void>)();
    const direct = browser.context as Record<string, unknown>;
    expect(direct.newPage).toBeUndefined();
    expect(pages.get('page-1')!.context).toBeDefined();
    expect(typeof (direct.clearCookies as unknown)).toBe('function');
  });

  it('serves an extension page through the proxy, aimed at the session page', async () => {
    const { host } = fakeHost((pages) => (owner) => {
      pages.set('page-1', { id: 'page-1', browserId: 'browser-x', ownerId: owner, url: 'about:blank', title: '' });
      return { text: '{"pageId":"page-1"}', images: [] };
    });
    const browser = createBrowserNamespace(host).bind(run('s1')) as Record<string, unknown> & {
      launch(): Promise<unknown>;
    };
    await browser.launch();
    const page = browser.page as { pageId: string; browserId: string; context(): Record<string, unknown> };
    expect([page.pageId, page.browserId]).toEqual(['page-1', 'browser-x']);
    expect(typeof page.context().clearCookies).toBe('function');
    expect(typeof (browser.context as Record<string, unknown>).clearCookies).toBe('function');
  });
});

describe('browser namespace with a profile browser', () => {
  function fakeProfile(): ProfileBrowser & { lock(): void; reselect(): void } {
    let locked = false;
    let stale = false;
    return {
      get locked() {
        return locked;
      },
      lock: () => {
        locked = true;
      },
      get stale() {
        return stale;
      },
      reselect: () => {
        stale = true;
      },
      opened: vi.fn(() => {
        stale = false;
      }),
      released: vi.fn(() => {
        locked = false;
      }),
      policy: vi.fn(() => ({ marker: 'policy' }) as unknown as ReturnType<ProfileBrowser['policy']>),
      launchInput: vi.fn(async (input: Record<string, unknown>) => ({ ...input, profileName: 'shop' })),
      redact: (text: string) => text.replaceAll('hunter2', '[redacted]'),
    };
  }

  it('still stops the capture a run armed after sensitive input locked traffic reads', async () => {
    const { host, call } = fakeHost(capturing);
    const profile = fakeProfile();
    const { run: ending, end } = endingRun('s1');
    const browser = createBrowserNamespace(host, profile).bind(ending) as Record<
      string,
      (o?: unknown) => Promise<unknown>
    >;
    await browser.launch!();
    await browser.listNetworkRequests!({ captureResponseBodies: true, urlPattern: '/v3/' });
    profile.lock();
    await expect(browser.listNetworkRequests!({})).rejects.toThrow();

    await end();

    expect(captureCalls(call, false)).toHaveLength(1);
  });

  it('refuses a replay once sensitive input locked traffic reads', async () => {
    const { host, call } = fakeHost(capturing);
    const profile = fakeProfile();
    const browser = createBrowserNamespace(host, profile).bind(run('s1')) as Record<
      string,
      (o?: unknown) => Promise<unknown>
    >;
    await browser.launch!();
    await browser.listNetworkRequests!({ captureResponseBodies: true, urlPattern: '/v4/', replayable: true });
    const captureId = inputOf(captureCalls(call, true)[0]).captureId;
    profile.lock();

    await expect(
      browser.replayCapturedRequest!({ captureId, requestId: 'cap-1', field: 'json:/offset', value: 25 }),
    ).rejects.toThrow(LOCKED_MESSAGE);
    expect(call.mock.calls.filter(([, tool]) => tool === 'browser_replay_captured_request')).toHaveLength(0);
  });

  it('applies the profile launch input and passes the policy to every call', async () => {
    // Arrange
    const { host, call } = fakeHost(launching);
    const profile = fakeProfile();
    const operationSignal = new AbortController().signal;
    const activeRun = { ...run('s1'), operationSignal };
    const browser = createBrowserNamespace(host, profile).bind(activeRun) as Record<
      string,
      (o?: unknown) => Promise<unknown>
    >;

    // Act
    await browser.launch({ url: 'https://shop.example' });

    // Assert
    expect(profile.launchInput).toHaveBeenCalledWith({ url: 'https://shop.example' }, expect.any(AbortSignal));
    expect(profile.policy).toHaveBeenCalledWith(activeRun.signal, operationSignal);
    expect(call).toHaveBeenCalledWith(
      'po-s1',
      'browser_launch',
      { url: 'https://shop.example', profileName: 'shop' },
      expect.any(AbortSignal),
      { marker: 'policy' },
      undefined,
    );
  });

  it('refuses a launch with a profile name that was never created, and launches a saved one', async () => {
    // Arrange
    const { host, call } = fakeHost(launching);
    const browser = createBrowserNamespace(host).bind(run('s1')) as Record<string, (o?: unknown) => Promise<unknown>>;

    // Act / Assert
    await expect(browser.launch!({ profileName: 'qa-ticket-42' })).rejects.toThrow(
      'No browser profile named "qa-ticket-42"',
    );
    expect(call).not.toHaveBeenCalled();
    await browser.launch!({ profileName: 'saved' });
    expect(call).toHaveBeenCalledWith(
      'po-s1',
      'browser_launch',
      { profileName: 'saved' },
      expect.any(AbortSignal),
      undefined,
      undefined,
    );
  });

  it('redacts resolved secrets from output and errors', async () => {
    // Arrange
    const { host, pages } = fakeHost(() => (_owner, toolName) => {
      if (toolName === 'browser_click') throw new Error('bad hunter2');
      return { text: 'got hunter2', images: [] };
    });
    const browser = createBrowserNamespace(host, fakeProfile()).bind(run('s1')) as Record<
      string,
      (o?: unknown) => Promise<unknown>
    >;

    // Act
    const text = await browser.listProfiles();
    pages.set('p', { id: 'p', browserId: 'b', ownerId: 'po-s1', url: '', title: '' });
    const failure = browser.click({ selector: '#a', pageId: 'p' });

    // Assert
    expect(text).toBe('got [redacted]');
    await expect(failure).rejects.toThrow('bad [redacted]');
  });

  it('keeps live capabilities in cyclic result graphs locked after sensitive input', async () => {
    const { host, pages } = fakeHost(launching);
    const profile = fakeProfile();
    const browser = createBrowserNamespace(host, profile).bind(run('s1')) as Record<string, unknown> & {
      launch(): Promise<unknown>;
    };
    await browser.launch();
    const locator = { count: vi.fn(() => 1) };
    const graph = { handles: [locator, locator], self: undefined as unknown };
    graph.self = graph;
    Object.assign(pages.get('page-1')!.page!, { evaluate: async () => graph });
    const live = browser.page as { evaluate(): Promise<typeof graph> };
    const result = await live.evaluate();
    expect(result.self).toBe(result);
    expect(result.handles[0]).toBe(result.handles[1]);
    const retained = result.handles[0]!;
    const count = retained.count;
    expect(count()).toBe(1);
    profile.lock();
    expect(() => retained.count).toThrow(LOCKED_MESSAGE);
    expect(() => count()).toThrow(LOCKED_MESSAGE);
    expect(locator.count).toHaveBeenCalledOnce();
  });

  it('refuses unsafe page reads, context and value-reading tools once a secret was typed', async () => {
    // Arrange
    const { host } = fakeHost(launching);
    const profile = fakeProfile();
    const browser = createBrowserNamespace(host, profile).bind(run('s1')) as Record<string, unknown> & {
      launch(): Promise<unknown>;
      evaluateScript(o: unknown): Promise<unknown>;
      navigate(o: unknown): Promise<unknown>;
    };
    await browser.launch();
    const earlier = browser.page as Record<string, unknown>;
    const earlierContext = earlier.context as () => unknown;

    // Act
    profile.lock();

    // Assert
    expect(() => browser.context).toThrow(LOCKED_MESSAGE);
    expect(() => (browser.page as Record<string, unknown>).context).toThrow(LOCKED_MESSAGE);
    expect(() => earlierContext()).toThrow(LOCKED_MESSAGE);
    expect(() => earlier.url).toThrow(LOCKED_MESSAGE);
    expect(() => earlier.evaluate).toThrow(LOCKED_MESSAGE);
    await expect(browser.evaluateScript({ function: '() => 1' })).rejects.toThrow(LOCKED_MESSAGE);
    await expect(browser.navigate({ url: 'https://shop.example/next' })).resolves.toBeDefined();
  });

  it('allows reviewed safe Playwright locator actions after sensitive input while locking reads, callbacks, responses and prior handles', async () => {
    // Arrange
    const { host, pages, call } = fakeHost(launching);
    const profile = fakeProfile();
    const operations: PoCodemodeOperation[] = [];
    let blockNext = false;
    const operation: PoCodemodeRun['operation'] = async (op, perform) => {
      operations.push(op);
      if (blockNext) {
        blockNext = false;
        throw new Error('Blocked by review');
      }
      return { value: await perform(op.args), notes: [] };
    };
    const browser = createBrowserNamespace(host, profile).bind({ ...run('s1'), operation }) as Record<
      string,
      unknown
    > & {
      launch(): Promise<unknown>;
      fill(o: unknown): Promise<unknown>;
      click(o: unknown): Promise<unknown>;
      inspectElement(o: unknown): Promise<unknown>;
      expect(o: unknown): Promise<unknown>;
      listConsoleMessages(o: unknown): Promise<unknown>;
    };
    await browser.launch();
    const nextLocator = {
      fill: vi.fn(async (_value?: string) => 'secret-leak-ignored'),
      click: vi.fn(async () => undefined),
      selectOption: vi.fn(async (_value?: string) => ['secret']),
      inputValue: vi.fn(async () => 'secret'),
      textContent: vi.fn(async () => 'secret'),
      count: vi.fn(async () => 1),
      isVisible: vi.fn(async () => true),
      waitFor: vi.fn(async () => undefined),
      first() {
        return this;
      },
      filter() {
        return this;
      },
    };
    const fakeHandle = { click: vi.fn(async () => 'secret'), fill: vi.fn(async () => 'secret') };
    const page = pages.get('page-1')!.page!;
    Object.assign(page, {
      locator: vi.fn(() => nextLocator),
      getByRole: vi.fn(() => nextLocator),
      goto: vi.fn(async () => ({ status: () => 200, text: async () => 'secret' })),
      reload: vi.fn(async () => ({ status: () => 200, text: async () => 'secret' })),
      goBack: vi.fn(async () => null),
      evaluate: vi.fn(async () => fakeHandle),
    });
    const earlierPage = browser.page as {
      locator(s: string): typeof nextLocator;
      evaluate(fn: () => unknown): Promise<typeof fakeHandle>;
    };
    const earlierLoc = earlierPage.locator('#pw');
    const capturedRead = earlierLoc.inputValue;
    const evalHandle = await earlierPage.evaluate(() => fakeHandle);

    // Act
    profile.lock();
    operations.length = 0;

    // Assert: safe locator chaining & non-thenable tracking work
    const chained = (
      browser.page as { locator(s: string): typeof nextLocator; getByRole(r: string): typeof nextLocator }
    )
      .locator('#next')
      .filter()
      .first();
    expect((chained as unknown as { then?: unknown }).then).toBeUndefined();
    expect(await chained.fill('continued')).toBeUndefined();
    expect(
      await (browser.page as { getByRole(r: string): typeof nextLocator }).getByRole('button').click(),
    ).toBeUndefined();
    expect(await chained.selectOption('opt')).toBeUndefined();

    // Navigation never returns raw Response
    expect(
      await (browser.page as { goto(u: string): Promise<unknown> }).goto('https://shop.example/after'),
    ).toBeUndefined();
    expect(await (browser.page as { reload(): Promise<unknown> }).reload()).toBeUndefined();
    expect(await (browser.page as { goBack(): Promise<unknown> }).goBack()).toBeUndefined();

    // Every safe action still ran through operation review with input redacted
    expect(operations.map((op) => op.name)).toEqual([
      'browser.fill',
      'browser.click',
      'browser.select',
      'browser.navigate',
      'browser.reload',
      'browser.goBack',
    ]);
    expect(operations[0]!.args).toEqual(['[private or unreadable input]']);

    // Review hooks can still block safe live actions
    blockNext = true;
    await expect(chained.click()).rejects.toThrow('Blocked by review');

    // Reads, assertions, callbacks and prior evaluate handles remain locked
    expect(() => chained.inputValue).toThrow(LOCKED_MESSAGE);
    expect(() => chained.textContent).toThrow(LOCKED_MESSAGE);
    expect(() => chained.count).toThrow(LOCKED_MESSAGE);
    expect(() => chained.isVisible).toThrow(LOCKED_MESSAGE);
    expect(() => chained.waitFor).toThrow(LOCKED_MESSAGE);
    expect(() => capturedRead()).toThrow(LOCKED_MESSAGE);
    expect(() => evalHandle.click).toThrow(LOCKED_MESSAGE);
    expect(() => evalHandle.fill).toThrow(LOCKED_MESSAGE);
    expect(() => (chained.click as unknown as (fn: () => void) => unknown)(() => undefined)).toThrow(LOCKED_MESSAGE);
    expect(() => (chained.filter as unknown as (opts: { fn: () => void }) => unknown)({ fn: () => undefined })).toThrow(
      LOCKED_MESSAGE,
    );

    // Normal namespace tool actions still work with review; locked tools stay locked
    await expect(browser.fill({ selector: '#next', value: 'tool-continued' })).resolves.toBeDefined();
    await expect(browser.click({ selector: '#submit' })).resolves.toBeDefined();
    await expect(browser.inspectElement({ selector: '#pw' })).rejects.toThrow(LOCKED_MESSAGE);
    await expect(browser.expect({ selector: '#pw' })).rejects.toThrow(LOCKED_MESSAGE);
    await expect(browser.listConsoleMessages({})).rejects.toThrow(LOCKED_MESSAGE);
    expect(call.mock.calls.some(([, name]) => name === 'browser_fill')).toBe(true);
    expect(call.mock.calls.some(([, name]) => name === 'browser_click')).toBe(true);

    // Errors thrown by live actions are redacted
    nextLocator.click.mockRejectedValueOnce(new Error('failed with hunter2'));
    await expect(chained.click()).rejects.toThrow('failed with [redacted]');

    // Profile change still invalidates locked safe handles
    profile.reselect();
    expect(() => chained.click).toThrow(STALE_MESSAGE);
  });

  it('clears the lock once a bare close leaves the session no pages, and keeps it while pages remain', async () => {
    // Arrange
    const { host, pages, closeOwnedPages } = fakeHost(launching);
    closeOwnedPages.mockImplementation(async () => {
      pages.clear();
      return undefined;
    });
    const profile = fakeProfile();
    const browser = createBrowserNamespace(host, profile).bind(run('s1')) as Record<string, unknown> & {
      launch(): Promise<unknown>;
      close(): Promise<unknown>;
      navigate(o: unknown): Promise<unknown>;
    };
    await browser.launch();
    profile.lock();
    await browser.navigate({ url: 'https://shop.example/next' });
    expect(profile.released).not.toHaveBeenCalled();

    // Act
    await browser.close();

    // Assert
    expect(profile.released).toHaveBeenCalledOnce();
    expect(profile.locked).toBe(false);
  });
  it('closes old profile pages and clears their secret lock before a relaunch', async () => {
    const { host, call, closeOwnedPages, pages } = fakeHost(launching);
    closeOwnedPages.mockImplementation(async () => {
      pages.clear();
    });
    const profile = fakeProfile();
    const browser = createBrowserNamespace(host, profile).bind(run('s1')) as Record<string, unknown> & {
      launch(): Promise<unknown>;
      evaluateScript(o: unknown): Promise<unknown>;
      navigate(o: unknown): Promise<unknown>;
      pages(): unknown[];
    };
    await browser.launch();
    profile.lock();
    profile.reselect();

    expect(browser.pages()).toEqual([]);
    await expect(browser.evaluateScript({ function: '() => 1' })).rejects.toThrow(STALE_MESSAGE);
    expect(closeOwnedPages).toHaveBeenCalledWith('s1');
    expect(profile.released).toHaveBeenCalledOnce();
    expect(call.mock.calls.map(([, toolName]) => toolName)).toEqual(['browser_launch']);
    await expect(browser.navigate({ url: 'https://shop.example/next' })).rejects.toThrow(NO_PAGE_MESSAGE);
    await browser.launch();
    await expect(browser.evaluateScript({ function: '() => 1' })).resolves.toBeDefined();
    expect(profile.opened).toHaveBeenCalledTimes(3);
  });
});

it('deduplicates live pins per execution, protects locator calls, and releases handles on disposal', async () => {
  const { host, pages } = fakeHost(launching);
  const dispose: (() => void | Promise<void>)[] = [];
  const controller = new AbortController();
  const bound = createBrowserNamespace(host).bind({
    sessionId: 's1',
    signal: controller.signal,
    onDispose: (cleanup) => {
      dispose.push(cleanup);
    },
  }) as Record<string, (...args: unknown[]) => unknown>;
  await bound.launch!();
  let finish!: () => void;
  const locator = {
    click: vi.fn(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    ),
  };
  Object.assign(pages.get('page-1')!.page!, { locator: () => locator });
  const live = bound.page as unknown as { locator(selector: string): { click(): Promise<void> }; context(): object };
  Reflect.get(bound, 'context');
  const work = live.locator('button').click();
  expect(host.pinPage).toHaveBeenCalledExactlyOnceWith('po-s1', 'page-1');
  expect(host.runPage).toHaveBeenCalledTimes(2);
  const release = vi.mocked(host.pinPage).mock.results[0]!.value;
  controller.abort();
  for (const cleanup of dispose) await cleanup();
  expect(release).toHaveBeenCalledOnce();
  expect(() => live.locator('button')).toThrow();
  finish();
  await work;
});

it('preserves ordinary JSON result fields rather than hiding live-only method names', async () => {
  const { host, pages } = fakeHost(launching);
  const bound = createBrowserNamespace(host).bind(run('s1')) as Record<string, (...args: unknown[]) => unknown>;
  await bound.launch!();
  const data = { close: 'data', pages: 3, nested: { newPage: true } };
  Object.assign(pages.get('page-1')!.page!, { evaluate: async () => data });
  const live = bound.page as unknown as { evaluate(): Promise<typeof data> };
  const result = await live.evaluate();
  expect(result.close).toBe('data');
  expect(result.nested.newPage).toBe(true);
});

it('preserves cyclic arguments and aliases across live method arguments while unwrapping nested locators', async () => {
  const { host, pages } = fakeHost(launching);
  const bound = createBrowserNamespace(host).bind(run('s1')) as Record<string, (...args: unknown[]) => unknown>;
  await bound.launch!();
  const locator = { count: () => 1 };
  const inspect = vi.fn((first: unknown, second: unknown) => {
    expect(first).toBe(second);
    const graph = first as { self: unknown; children: unknown[]; has: unknown };
    expect(graph.self).toBe(graph);
    expect(graph.children[0]).toBe(graph);
    expect(graph.children[1]).toBe(graph.children);
    expect(graph.has).toBe(locator);
    return true;
  });
  Object.assign(pages.get('page-1')!.page!, { locator: () => locator, inspect });
  const live = bound.page as unknown as { locator(): object; inspect(first: object, second: object): boolean };
  const graph = { self: undefined as unknown, children: [] as unknown[], has: live.locator() };
  graph.self = graph;
  graph.children.push(graph, graph.children);
  expect(live.inspect(graph, graph)).toBe(true);
  expect(inspect).toHaveBeenCalledOnce();
  expect(graph.has).not.toBe(locator);
});

it('preserves cyclic live result graphs, aliases, and ordinary data keys', async () => {
  const { host, pages } = fakeHost(launching);
  const bound = createBrowserNamespace(host).bind(run('s1')) as Record<string, (...args: unknown[]) => unknown>;
  await bound.launch!();
  const data = { close: 'data', pages: 3, parent: undefined as unknown };
  const graph: unknown[] = [data, data];
  graph.push(graph);
  data.parent = graph;
  Object.assign(pages.get('page-1')!.page!, { evaluate: async () => graph });
  const live = bound.page as unknown as { evaluate(): Promise<unknown[]> };
  const result = await live.evaluate();
  expect(result[0]).toBe(result[1]);
  expect(result[2]).toBe(result);
  const item = result[0] as typeof data;
  expect(item.parent).toBe(result);
  expect(item.close).toBe('data');
  expect(item.pages).toBe(3);
});

describe('browser input operation dispatch', () => {
  const inspected = {
    tagName: 'textarea',
    role: 'textbox',
    placeholder: null,
    value: 'abc',
    rect: { x: 1, y: 2, width: 30, height: 40 },
    field: {
      inputType: null,
      contentEditable: false,
      name: 'body',
      labelText: 'Comment',
      hintText: null,
      frameOrigin: 'https://example.com',
      editableText: null,
      selection: { start: 1, end: 1 },
      outline: null,
      // Inside a frame offset by (100, 200) in the top page.
      topRect: { x: 101, y: 202, width: 30, height: 40 } as {
        x: number;
        y: number;
        width: number;
        height: number;
      } | null,
    },
  };
  /** Launching, plus an inspect that answers with one textarea. */
  const reviewing =
    (pages: Map<string, Entry>): Respond =>
    (owner, toolName, input) =>
      toolName === 'browser_inspect_element'
        ? { text: JSON.stringify({ matched: true, element: inspected }), images: [] }
        : launching(pages)(owner, toolName, input);
  const toolsCalled = (call: ReturnType<typeof fakeHost>['call']) => call.mock.calls.map(([, name]) => name);
  const launched = async (operation?: PoCodemodeRun['operation'], captureDirectory?: () => Promise<string>) => {
    const fake = fakeHost(reviewing);
    const namespace = createBrowserNamespace(fake.host, undefined, captureDirectory);
    await (namespace.bind(run('s1')).launch as () => Promise<unknown>)();
    const browser = namespace.bind({
      ...run('s1'),
      operation,
    }) as Record<string, (options?: unknown) => Promise<unknown>>;
    fake.call.mockClear();
    return { ...fake, browser };
  };

  it('fills without probing the page when there is no operation runner', async () => {
    const { browser, call } = await launched();
    await browser.fill!({ label: 'Comment', value: 'hi' });
    expect(toolsCalled(call)).toEqual(['browser_fill']);
  });

  it('dispatches fill to a plugin hook, which can block before the tool runs', async () => {
    const blocked: PoCodemodeRun['operation'] = async (operation) => {
      expect(operation).toMatchObject({ name: 'browser.fill', content: { text: 'hi' } });
      throw new Error('Blocked by plugin hook');
    };
    const { browser, call } = await launched(blocked);
    await expect(browser.fill!({ label: 'Comment', value: 'hi' })).rejects.toThrow('Blocked by plugin hook');
    expect(toolsCalled(call)).toEqual(['browser_inspect_element']);
  });

  it('remembers field hints across executions, but not across sessions or paths', async () => {
    let hintText: string | null = 'What is happening?!';
    const fake = fakeHost((pages) => {
      const base = launching(pages);
      return (owner, tool, args) =>
        tool === 'browser_inspect_element'
          ? {
              text: JSON.stringify({
                matched: true,
                element: { ...inspected, field: { ...inspected.field, hintText } },
              }),
              images: [],
            }
          : base(owner, tool, args);
    });
    const namespace = createBrowserNamespace(fake.host);
    expect(namespace.selfDispatch).toBe(true);
    expect(namespace.declarations).toContain('hintText: string | null');
    const calls: PoCodemodeOperation[] = [];
    const operation: NonNullable<PoCodemodeRun['operation']> = async (call, perform) => {
      if (call.name !== 'browser.launch') calls.push(call);
      return { value: await perform(call.args), notes: [] };
    };
    const first = namespace.bind({ ...run('s1'), operation }) as Record<
      string,
      (options?: unknown) => Promise<unknown>
    >;
    await first.launch!();
    fake.pages.get('page-1')!.url = 'https://example.com/compose/post';
    await first.fill!({ label: 'Comment', value: 'one' });
    hintText = null;
    const later = namespace.bind({ ...run('s1'), operation }) as typeof first;
    await later.fill!({ label: 'Comment', value: 'two' });
    expect(calls.map((call) => call.facts?.['field.placeholder'])).toEqual([
      'What is happening?!',
      'What is happening?!',
    ]);
    fake.pages.get('page-1')!.url = 'https://example.com/other';
    await later.fill!({ label: 'Comment', value: 'three' });
    expect(calls.at(-1)?.facts).not.toHaveProperty('field.placeholder');
    const other = createBrowserNamespace(fake.host).bind({ ...run('s2'), operation }) as typeof first;
    await other.launch!();
    fake.pages.get('page-2')!.url = 'https://example.com/compose/post';
    await other.fill!({ label: 'Comment', value: 'four' });
    expect(calls.at(-1)?.facts).not.toHaveProperty('field.placeholder');
  });

  it('blocks namespace click with resolved target facts and no inferred field content', async () => {
    const seen: PoCodemodeOperation[] = [];
    const { browser, call } = await launched(async (operation) => {
      seen.push(operation);
      throw new Error('click blocked');
    });
    await expect(browser.click!({ selector: '#send' })).rejects.toThrow('click blocked');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      name: 'browser.click',
      facts: { action: 'click', 'target.tagName': 'textarea', 'target.label': 'Comment' },
    });
    expect(seen[0]).not.toHaveProperty('content');
    expect(seen[0]?.facts).not.toHaveProperty('field.kind');
    expect(toolsCalled(call)).toEqual(['browser_inspect_element']);
  });

  it('blocks evaluate through both routes, without running page code or associating a field', async () => {
    const seen: PoCodemodeOperation[] = [];
    const { browser, pages, call } = await launched(async (operation) => {
      seen.push(operation);
      throw new Error('evaluate blocked');
    });
    const evaluate = vi.fn(async () => 'effect');
    Object.assign(pages.get('page-1')!.page!, { evaluate });
    await expect(browser.evaluateScript!({ function: '() => document.title' })).rejects.toThrow('evaluate blocked');
    const live = browser.page as unknown as { evaluate(fn: () => unknown): Promise<unknown> };
    await expect(live.evaluate(() => 'effect')).rejects.toThrow('evaluate blocked');
    expect(seen.map((operation) => operation.name)).toEqual(['browser.evaluateScript', 'browser.evaluateScript']);
    expect(seen.every((operation) => !operation.content && !operation.facts?.['target.tagName'])).toBe(true);
    expect(evaluate).not.toHaveBeenCalled();
    expect(call).not.toHaveBeenCalled();
  });

  it('preserves synchronous live locator chains and dispatches click exactly once', async () => {
    const seen: PoCodemodeOperation[] = [];
    const { browser, pages } = await launched(async (operation, perform) => {
      seen.push(operation);
      return { value: await perform(operation.args), notes: [] };
    });
    const click = vi.fn(async () => undefined);
    const locator = { first: () => locator, click };
    const getByRole = vi.fn(() => locator);
    Object.assign(pages.get('page-1')!.page!, { getByRole });
    const live = browser.page as unknown as { getByRole(role: string): typeof locator };
    const chain = live.getByRole('button').first();
    expect(chain).not.toBeInstanceOf(Promise);
    expect(seen).toEqual([]);
    await chain.click();
    expect(getByRole).toHaveBeenCalledTimes(1);
    expect(click).toHaveBeenCalledTimes(1);
    expect(seen.map((operation) => operation.name)).toEqual(['browser.click']);
  });

  it('blocks live locator clicks before their effect', async () => {
    const { browser, pages } = await launched(async (operation) => {
      expect(operation.name).toBe('browser.click');
      throw new Error('blocked live click');
    });
    const click = vi.fn(async () => undefined);
    Object.assign(pages.get('page-1')!.page!, { locator: () => ({ click }) });
    const live = browser.page as unknown as { locator(selector: string): { click(): Promise<void> } };
    await expect(live.locator('#send').click()).rejects.toThrow('blocked live click');
    Object.assign(pages.get('page-1')!.page!, {
      click,
      locator: () => {
        throw new Error('inspection unavailable');
      },
    });
    const page = browser.page as unknown as { click(selector: string): Promise<void> };
    await expect(page.click('#send')).rejects.toThrow('blocked live click');
    expect(click).not.toHaveBeenCalled();
  });

  it('refuses argument patches before namespace or enriched input effects', async () => {
    const { browser, call, pages } = await launched(async (operation, perform) => {
      expect(() => operation.validateArgs?.(['patched'])).toThrow('argument patches are not supported');
      return { value: await perform(['patched']), notes: [] };
    });
    await expect(browser.click!({ selector: '#send' })).rejects.toThrow('argument patches are not supported');
    await expect(browser.fill!({ label: 'Comment', value: 'original' })).rejects.toThrow(
      'argument patches are not supported',
    );
    const evaluate = vi.fn(async () => 'effect');
    Object.assign(pages.get('page-1')!.page!, { evaluate });
    const live = browser.page as unknown as { evaluate(): Promise<unknown> };
    await expect(live.evaluate()).rejects.toThrow('argument patches are not supported');
    expect(evaluate).not.toHaveBeenCalled();
    expect(toolsCalled(call)).toEqual(['browser_inspect_element', 'browser_inspect_element']);
  });

  it('dispatches a masked generic input event for passwords and unreadable targets', async () => {
    const seen: PoCodemodeOperation[] = [];
    const { browser, call } = await launched(async (operation, perform) => {
      seen.push(operation);
      return { value: await perform(operation.args), notes: [] };
    });
    const original = call.getMockImplementation()!;
    let password = true;
    call.mockImplementation(async (...args) =>
      args[1] === 'browser_inspect_element'
        ? {
            text: JSON.stringify({
              element: password
                ? { ...inspected, tagName: 'input', field: { ...inspected.field, inputType: 'password' } }
                : null,
            }),
            images: [],
          }
        : original(...args),
    );
    await browser.fill!({ selector: '#password', value: 'private text' });
    password = false;
    await browser.type!({ selector: '#missing', text: 'unreadable text' });
    expect(seen.map((operation) => operation.name)).toEqual(['browser.fill', 'browser.type']);
    expect(seen.every((operation) => operation.args[0] === '[private or unreadable input]' && !operation.content)).toBe(
      true,
    );
    expect(JSON.stringify(seen)).not.toContain('private text');
    expect(JSON.stringify(seen)).not.toContain('unreadable text');
    expect(toolsCalled(call).filter((name) => name === 'browser_fill' || name === 'browser_type')).toEqual([
      'browser_fill',
      'browser_type',
    ]);
  });

  it('uses the canonical pressKey action on live keyboard input without guessing a focused field', async () => {
    const seen: PoCodemodeOperation[] = [];
    const { browser, pages } = await launched(async (operation) => {
      seen.push(operation);
      throw new Error('blocked key');
    });
    const press = vi.fn(async () => undefined);
    Object.assign(pages.get('page-1')!.page!, { keyboard: { press } });
    const live = browser.page as unknown as { keyboard: { press(key: string): Promise<void> } };
    await expect(live.keyboard.press('Enter')).rejects.toThrow('blocked key');
    expect(seen[0]).toMatchObject({ name: 'browser.pressKey', facts: { action: 'pressKey' } });
    expect(seen[0]?.facts).not.toHaveProperty('target.tagName');
    expect(press).not.toHaveBeenCalled();
  });

  it('dispatches enriched live fill exactly once without a second generic event', async () => {
    const seen: PoCodemodeOperation[] = [];
    const { browser, pages } = await launched(async (operation, perform) => {
      seen.push(operation);
      return { value: await perform(operation.args), notes: [] };
    });
    const fill = vi.fn(async () => undefined);
    const evaluate = vi.fn(async (_probe: unknown, ref?: string) => (ref ? inspected.field : inspected));
    Object.assign(pages.get('page-1')!.page!, {
      locator: () => ({ fill, evaluate, boundingBox: async () => inspected.rect }),
    });
    const live = browser.page as unknown as { locator(selector: string): { fill(value: string): Promise<void> } };
    await live.locator('#body').fill('draft');
    expect(fill).toHaveBeenCalledExactlyOnceWith('draft');
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({
      name: 'browser.fill',
      args: ['draft'],
      content: { text: 'draft' },
      facts: { 'field.label': 'Comment' },
    });
  });

  it('keeps pending error identity and supplies the browser feedback redactor', async () => {
    const fake = fakeHost(reviewing);
    const profile: ProfileBrowser = {
      locked: false,
      stale: false,
      opened: vi.fn(),
      released: vi.fn(),
      policy: () => undefined,
      launchInput: async (options) => options,
      redact: (text) => text.replaceAll('private-token', '[redacted]'),
    };
    const namespace = createBrowserNamespace(fake.host, profile);
    await (namespace.bind(run('s1')).launch as () => Promise<unknown>)();
    const pending = Object.assign(new Error('pending private-token'), {
      name: 'ApprovalPendingError',
      approvalId: 'a1',
    });
    const browser = namespace.bind({
      ...run('s1'),
      operation: async (operation) => {
        expect(operation.redactFeedback?.('private-token')).toBe('[redacted]');
        throw pending;
      },
    }) as Record<string, (options?: unknown) => Promise<unknown>>;
    await expect(browser.click!({ selector: '#send' })).rejects.toMatchObject({
      name: 'ApprovalPendingError',
      approvalId: 'a1',
      message: 'pending [redacted]',
    });
  });

  it.each(['fill', 'click'])('refuses %s after a competing edit during review', async (method) => {
    const { browser, call } = await launched(async (operation, perform) => {
      call.mockResolvedValueOnce({
        text: JSON.stringify({ element: { ...inspected, value: 'new human text' } }),
        images: [],
      });
      return { value: await perform(operation.args), notes: [] };
    });
    await expect(
      browser[method]!({ label: 'Comment', ...(method === 'fill' ? { value: 'agent' } : {}) }),
    ).rejects.toThrow('changed during review');
    expect(toolsCalled(call)).toEqual(['browser_inspect_element', 'browser_inspect_element']);
  });

  it('refuses a pending fill after navigation even with an identical field', async () => {
    const { browser, call, pages } = await launched(async (operation, perform) => {
      pages.get('page-1')!.url = 'https://example.com/other';
      return { value: await perform(operation.args), notes: [] };
    });
    await expect(browser.fill!({ label: 'Comment', value: 'agent' })).rejects.toThrow('changed during review');
    expect(toolsCalled(call)).toEqual(['browser_inspect_element']);
  });

  it('permits only one reviewed writer from two bindings of the same page', async () => {
    const fake = fakeHost(reviewing);
    const ns = createBrowserNamespace(fake.host);
    await (ns.bind(run('s1')).launch as () => Promise<unknown>)();
    let release!: () => void;
    const hold = new Promise<void>((resolve) => {
      release = resolve;
    });
    let arrivals = 0;
    const bind = () =>
      ns.bind({
        ...run('s1'),
        operation: async (op, perform) => {
          if (++arrivals === 2) release();
          await hold;
          return { value: await perform(op.args), notes: [] };
        },
      }) as Record<string, (input: unknown) => Promise<unknown>>;
    const outputs = await Promise.allSettled(['one', 'two'].map((value) => bind().fill!({ label: 'Comment', value })));
    expect(outputs.filter((output) => output.status === 'fulfilled')).toHaveLength(1);
    expect(toolsCalled(fake.call).filter((name) => name === 'browser_fill')).toHaveLength(1);
  });

  it('dispatches typed text at the caret and passes hook notes through', async () => {
    const calls: PoCodemodeOperation[] = [];
    const { browser, call } = await launched(async (operation, perform) => {
      calls.push(operation);
      return { value: await perform(operation.args), notes: ['Plugin hook note'] };
    });
    const text = await browser.type!({ label: 'Comment', text: 'XY' });
    expect(calls).toEqual([
      expect.objectContaining({
        name: 'browser.type',
        args: ['XY'],
        facts: expect.objectContaining({ 'field.name': 'body' }),
        content: { text: 'aXYbc', inserted: 'XY' },
      }),
    ]);
    expect(text).toContain('Plugin hook note');
    expect(call.mock.calls[0]?.[2]).not.toHaveProperty('text');
    expect(toolsCalled(call)).toEqual(['browser_inspect_element', 'browser_inspect_element', 'browser_type']);
  });

  it('lets plugins request approval screenshots before mutating the page', async () => {
    const { browser, call } = await launched(
      async (operation) => {
        const evidence = await operation.evidence?.();
        expect(evidence).toEqual({
          unavailable: false,
          artifacts: [
            { label: 'Visible area screenshot', path: expect.stringMatching(/^screenshots\/.+-visible-area\.jpeg$/u) },
            { label: 'Full-page screenshot', path: expect.stringMatching(/^screenshots\/.+-full-page\.jpeg$/u) },
          ],
        });
        throw new Error('Waiting for plugin approval');
      },
      async () => '/artifacts/s1/screenshots',
    );
    const source = call.getMockImplementation()!;
    call.mockImplementation(async (...args) => {
      if (args[1] === 'browser_screenshot' && typeof args[2].path === 'string') {
        return { text: `Screenshot saved to: ${args[2].path}`, images: [] };
      }
      return source(...args);
    });
    await expect(browser.fill!({ label: 'Comment', value: 'draft' })).rejects.toThrow('Waiting for plugin approval');
    expect(toolsCalled(call)).toEqual(['browser_inspect_element', 'browser_screenshot', 'browser_screenshot']);
  });
});

describe('browserOperations', () => {
  it('declares enriched input operations and one shared name per action across routes', () => {
    const operations = browserOperations([
      { name: 'click', toolName: 'browser_click', schema: { type: 'object' } },
      { name: 'fill', toolName: 'browser_fill', schema: { type: 'object' } },
    ]);
    const byName = new Map(operations.map((operation) => [operation.name, operation]));
    expect(byName.get('browser.fill')).toMatchObject({
      args: '[text: string]',
      facts: expect.arrayContaining(['origin', 'path', 'field.placeholder']),
      fields: ['content', 'recheck', 'capture', 'evidence'],
    });
    expect(byName.get('browser.click')).toMatchObject({
      args: '[options: Record<string, unknown>] | readonly unknown[]',
    });
    expect(byName.get('browser.pressKey')).toMatchObject({ args: 'readonly unknown[]' });
    expect(byName.get('browser.closeOwnedPages')).toMatchObject({
      args: '[]',
      facts: ['action', 'origin', 'path', 'pageId'],
    });
    expect(byName.has('browser.live.<method>')).toBe(true);
    expect(operations.filter((operation) => operation.name === 'browser.fill')).toHaveLength(1);
  });
});

describe('shared browser routing', () => {
  function fixture() {
    let granted = true;
    let generation = 1;
    const { signal } = new AbortController();
    const runtime = {
      readBrowserResources: () =>
        granted ? { search: { mode: 'extension' as const, profileName: 'po-shared-search' } } : Object.create(null),
      readSelection: () => ({
        signal,
        generation,
        integration: { browser: { profileName: 'private', allowedOrigins: [], proxySecret: 'PROXY' } },
      }),
      resolveProxySecret: vi.fn(async () => 'http://user:private-pass@example.com'),
      resolveSecret: vi.fn(async () => 'private-value'),
    };
    const fake = fakeHost((pages) => {
      const base = launching(pages);
      return (owner, tool, input) => {
        if (tool === 'browser_list_profiles')
          return { text: JSON.stringify({ profiles: [{ name: 'private' }, { name: 'po-shared-other' }] }), images: [] };
        if (tool !== 'browser_launch' || !input.strictChromeForTesting) return base(owner, tool, input);
        pages.set('tab', { id: 'tab', browserId: 'chrome', ownerId: owner, url: '', title: '' });
        return { text: JSON.stringify({ pageId: 'tab', browserId: 'chrome', mode: 'extension' }), images: [] };
      };
    });
    const namespace = createBrowserNamespace(
      fake.host,
      createProfileBrowser(() => runtime),
    );
    const browser = namespace.bind(run('s1')) as Record<string, (input?: unknown) => Promise<unknown>>;
    return {
      ...fake,
      browser,
      runtime,
      namespace,
      revoke: () => {
        granted = false;
      },
      switchProfile: () => {
        generation++;
      },
    };
  }

  it('routes a granted launch without private settings and requires a page across identities', async () => {
    const { browser, runtime, call, namespace } = fixture();
    expect(browser.resources()).toEqual(['search']);
    expect(JSON.parse(String(await browser.listProfiles()))).toEqual({
      profiles: [{ name: 'private' }],
      profileCount: 1,
    });
    await browser.launch({ resource: 'search', url: 'https://example.com' });
    expect(call.mock.lastCall?.[2]).toEqual({
      mode: 'extension',
      profileName: 'po-shared-search',
      strictChromeForTesting: true,
      url: 'https://example.com',
    });
    expect(runtime.resolveProxySecret).not.toHaveBeenCalled();
    expect(() => browser.page).toThrow(/pageId/u);
    await browser.launch();
    expect(runtime.resolveProxySecret).toHaveBeenCalledOnce();
    expect(browser.pages()).toContainEqual(expect.objectContaining({ pageId: 'tab', resource: 'search' }));
    await expect(browser.snapshot()).rejects.toThrow(/explicit pageId/u);
    await browser.snapshot({ pageId: 'tab' });
    expect((call.mock.lastCall as unknown[])?.[4]).toBeUndefined();
    await browser.snapshot({ pageId: 'page-1' });
    expect((call.mock.lastCall as unknown[])?.[4]).toMatchObject({ generation: 1 });
    await expect(browser.fill({ pageId: 'tab', value: '{{ secrets.PASS }}' })).rejects.toThrow(/templates/u);
    await expect(browser.type({ pageId: 'tab', text: '{{ env.USER }}' })).rejects.toThrow(/templates/u);
    expect(runtime.resolveSecret).not.toHaveBeenCalled();
    await browser.close({ browserId: 'chrome' });
    expect(call.mock.lastCall?.slice(0, 3)).toEqual(['po-s1', 'browser_close', { browserId: 'chrome' }]);
    expect((call.mock.lastCall as unknown[])?.[4]).toBeUndefined();
    const foreign = namespace.bind(run('s2')) as typeof browser;
    await expect(foreign.snapshot({ pageId: 'tab' })).rejects.toThrow(FOREIGN_PAGE_MESSAGE);
  });

  it.each(['close', 'closeOwnedPages'])('refuses %s approved for an earlier selection', async (method) => {
    const { browser, namespace, switchProfile, closeOwnedPages } = fixture();
    await browser.launch({ resource: 'search' });
    const reviewed = namespace.bind({
      ...run('s1'),
      operation: async (call, perform) => {
        switchProfile();
        return { value: await perform(call.args), notes: [] };
      },
    }) as typeof browser;
    await expect(reviewed[method]()).rejects.toThrow(STALE_MESSAGE);
    expect(closeOwnedPages).not.toHaveBeenCalled();
  });

  it('invalidates revoked grants and previously borrowed live handles', async () => {
    const { browser, revoke, switchProfile, closeOwnedPages } = fixture();
    await browser.launch();
    const handle = browser.page as unknown as { url(): string };
    switchProfile();
    expect(() => handle.url()).toThrow(STALE_MESSAGE);
    await browser.launch({ resource: 'search' });
    expect(() => handle.url()).toThrow(STALE_MESSAGE);
    revoke();
    expect(browser.resources()).toEqual([]);
    expect(browser.pages()).toEqual([]);
    await expect(browser.snapshot({ pageId: 'tab' })).rejects.toThrow(STALE_MESSAGE);
    expect(closeOwnedPages).toHaveBeenCalledWith('s1');
    await expect(browser.launch({ resource: 'search' })).rejects.toThrow(/not authorized/u);
  });
});

it('matches the discovery contract', () => {
  assertCodemodeContract({
    namespace: createBrowserNamespace(fakeHost(launching).host),
    run: run('s1'),
    accessorFixtures: {
      context: { clearCookies: vi.fn() },
      page: {
        goto: vi.fn(),
        reload: vi.fn(),
        url: vi.fn(),
        title: vi.fn(),
        content: vi.fn(),
        click: vi.fn(),
        fill: vi.fn(),
        type: vi.fn(),
        hover: vi.fn(),
        selectOption: vi.fn(),
        textContent: vi.fn(),
        innerText: vi.fn(),
        inputValue: vi.fn(),
        waitForSelector: vi.fn(),
        waitForTimeout: vi.fn(),
        waitForResponse: vi.fn(),
        getByRole: vi.fn(),
        getByText: vi.fn(),
        getByLabel: vi.fn(),
        getByPlaceholder: vi.fn(),
        getByTestId: vi.fn(),
        locator: vi.fn(),
        context: vi.fn(),
      },
    },
    examples: 'const selection: Promise<string[] | void> = browser.page.locator("select").selectOption("a");',
  });
});
