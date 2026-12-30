import type { WebPluginDefinition, WebPluginRuntime } from '@agimon-ai/po-core/web';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { SessionWebComposition } from '../../src/types/hub';
import { defaultWebLogger } from '../../src/types/logger';

const mocks = vi.hoisted(() => ({
  subscribeWebPluginRegistry: vi.fn(() => () => undefined),
  activateVerifiedBundle: vi.fn(),
  allPluginLocales: vi.fn(() => []),
  activateVerifiedPluginComposition: vi.fn(),
  activateWebPluginSession: vi.fn(),
  installSessionWebPlugins: vi.fn(),
  installedWebPlugins: vi.fn(),
  activateWebPluginWorkspace: vi.fn(),
  bindSessionWebWorkspace: vi.fn(),
  installHostWebPlugins: vi.fn(),
  installWorkspaceWebPlugins: vi.fn(),
  removeWorkspaceWebPlugins: vi.fn(),
  removeHostWebPlugins: vi.fn(),
  fetch: vi.fn(),
  importSlotEntry: vi.fn(),
  setWebPluginLoadDiagnostics: vi.fn(),
  removeSessionWebPlugins: vi.fn(),
  replaceWebPluginSlot: vi.fn(),
  startPluginDefinitions: vi.fn(),
  startWebPlugins: vi.fn(),
  webPluginDiagnostics: vi.fn(() => []),
}));

vi.mock('../../src/pwa/workerClient', () => ({
  activateVerifiedBundle: mocks.activateVerifiedBundle,
  activateVerifiedPluginComposition: mocks.activateVerifiedPluginComposition,
}));
vi.mock('../../src/web/lib/importSlotEntry', () => ({ importSlotEntry: mocks.importSlotEntry }));
const telemetry = vi.hoisted(() => ({ recorded: [] as { name: string; attributes?: Record<string, unknown> }[] }));
vi.mock('../../../../core/po-web-dashboard/src/web/lib/browserTelemetry', async (importOriginal) => ({
  ...(await importOriginal<object>()),
  recordBrowserPerformance: (event: (typeof telemetry.recorded)[number]) => telemetry.recorded.push(event),
}));
vi.mock('../../../../core/po-web-dashboard/src/web/lib/pluginRegistry', () => mocks);
vi.mock('../../../../core/po-web-dashboard/src/web/lib/sealedSession', () => ({
  sealedHttpSession: { fetch: mocks.fetch },
}));

import {
  beginHostInventoryRequest,
  retryHostInventory,
  hostDirectory,
  admitHostPlugins,
  admittedHomeHosts,
  refreshWebPluginCompositions,
  reloadWebTemplateDecision,
  retryWebPluginCompositions,
  focusSessionWebPlugins,
  readRemoteWebCompositions,
  focusWebPluginStyles,
  openVerifiedAssetHandles,
  STYLE_LOAD_TIMEOUT_MS,
  evictUnheldSessionWebPlugins,
  removeSessionWebPluginRuntime,
  startSessionWebPluginRuntime,
  webPluginCompositionStore,
  webPluginMountState,
} from '../../src/web/lib/pluginRuntime';

it('loads the host directory through the sealed HTTP session', async () => {
  const hosts = [{ hostKey: 'studio', label: 'Studio', origin: 'https://studio.example' }];
  mocks.fetch.mockResolvedValueOnce(Response.json({ hosts }));
  retryHostInventory();
  expect(mocks.fetch).toHaveBeenCalledWith('/api/hosts', { cache: 'no-store' });
  await vi.waitFor(() => expect(hostDirectory.state).toMatchObject({ status: 'available', hosts }));
  beginHostInventoryRequest()([]);
});

it('ignores stale host snapshots and preserves the last admission through an error', () => {
  const hosts = [{ hostKey: 'studio', label: 'Studio', origin: 'https://studio.example' }];
  const stale = beginHostInventoryRequest();
  beginHostInventoryRequest()(hosts);
  expect(stale([])).toBe(false);
  expect(hostDirectory.state).toMatchObject({ status: 'available', hosts });
  beginHostInventoryRequest()();
  expect(hostDirectory.state).toMatchObject({ status: 'error', hosts });
  beginHostInventoryRequest()([]);
  expect(hostDirectory.state).toMatchObject({ status: 'available', hosts: [] });
});

describe('admitHostPlugins', () => {
  it('admits only matching local bundles and sends mismatches and unknown packages to their host', () => {
    const local = { name: 'match', contractFingerprint: 'c7-match', plugin: { id: 'local' } };
    const host = {
      hostId: 'other-host',
      url: 'https://other.example',
      packages: [
        { name: 'match', contractFingerprint: 'c7-match' },
        { name: 'mismatch', contractFingerprint: 'c7-remote' },
        { name: 'unknown', contractFingerprint: 'c7-unknown' },
        { name: 'empty', contractFingerprint: '' },
      ],
    };
    const result = admitHostPlugins(host, [
      local,
      { name: 'mismatch', contractFingerprint: 'c7-local', plugin: { id: 'mismatch' } },
      { name: 'empty', contractFingerprint: '', plugin: { id: 'empty' } },
    ]);
    expect(result).toEqual([
      { kind: 'admitted', package: local },
      ...Array.from({ length: 3 }, () => ({ kind: 'open-on-host', hostId: host.hostId, url: host.url })),
    ]);
    expect(result[0]).toHaveProperty('package', local);
    if (result[0].kind === 'admitted') expect(result[0].package).toBe(local);
  });
});

interface FakeElement {
  dataset: Record<string, string>;
  href: string;
  media: string;
  rel: string;
  removed: boolean;
  src: string;
  tag: string;
  addEventListener(type: string, listener: () => void): void;
  dispatch(type: string): void;
  remove(): void;
  /** How many times the element was put into the head: a move re-applies a real stylesheet. */
  inserts: number;
  readonly isConnected: boolean;
  after(element: FakeElement): void;
  compareDocumentPosition(other: FakeElement): number;
}

let appended: FakeElement[];
let automaticScriptLoad: boolean;
let automaticStyleLoad: boolean;
/** The webPlugin each `/slots/<slot>.js` entry exports; a slot without one fails to import. */
let slotPlugins: Record<string, WebPluginDefinition>;
/** Slot imports held back while automaticScriptLoad is off. */
let pendingImports: { url: string; release: () => void }[];
let styleFailure: boolean;

function slotOf(url: string): string {
  return /\/slots\/([^/]+)\.js$/.exec(url)?.[1] ?? url;
}

function fakeElement(tag: string): FakeElement {
  const listeners = new Map<string, Array<() => void>>();
  return {
    dataset: {},
    href: '',
    media: '',
    rel: '',
    removed: false,
    src: '',
    tag,
    addEventListener(type, listener) {
      const current = listeners.get(type) ?? [];
      current.push(listener);
      listeners.set(type, current);
    },
    dispatch(type) {
      for (const listener of listeners.get(type) ?? []) listener();
      listeners.delete(type);
    },
    remove() {
      this.removed = true;
    },
    inserts: 0,
    get isConnected() {
      return !this.removed && appended.includes(this);
    },
    after(element) {
      insert(element, appended.indexOf(this) + 1);
    },
    compareDocumentPosition(other) {
      // DOCUMENT_POSITION_FOLLOWING (4) or PRECEDING (2), as the browser reports for connected nodes.
      return appended.indexOf(other) > appended.indexOf(this) ? 4 : 2;
    },
  };
}

/** Places an element in the fake head at a position, moving it if it is already there. */
function insert(element: FakeElement, at: number): void {
  const index = appended.indexOf(element);
  if (index !== -1) appended.splice(index, 1);
  appended.splice(index !== -1 && index < at ? at - 1 : at, 0, element);
  element.removed = false;
  element.inserts += 1;
  queueMicrotask(() => {
    if (automaticStyleLoad) element.dispatch(styleFailure ? 'error' : 'load');
  });
}

function composition(
  id: string,
  revision: number,
  stylePaths: string[] = [],
  plugins?: string[],
): SessionWebComposition {
  return {
    ...(plugins === undefined ? {} : { plugins }),
    pluginEntries: (plugins ?? ['fixture']).map((slot): [string, string] => [slot, `/slots/${slot}.js`]),
    id: id.repeat(64),
    revision,
    manifestUrl: `/api/web-plugins/${id.repeat(64)}/${String(revision)}/manifest`,
    rawAssetBaseUrl: `/api/web-plugins/${id.repeat(64)}/${String(revision)}/assets`,
    verifiedAssetBaseUrl: `/verified-plugins/${id.repeat(64)}/${String(revision)}`,
    assetPaths: [],
    stylePaths,
    channels: [],
  };
}

beforeEach(() => {
  appended = [];
  automaticScriptLoad = true;
  automaticStyleLoad = true;
  slotPlugins = { fixture: { id: 'fixture' } };
  pendingImports = [];
  styleFailure = false;
  vi.clearAllMocks();
  mocks.importSlotEntry.mockImplementation(async (url: string) => {
    if (!automaticScriptLoad) await new Promise<void>((release) => pendingImports.push({ url, release }));
    const webPlugin = slotPlugins[slotOf(url)];
    if (webPlugin === undefined) throw new Error(`Failed to fetch dynamically imported module: ${url}`);
    return { webPlugin };
  });
  mocks.activateVerifiedBundle.mockResolvedValue({ ok: true, revision: 1 });
  mocks.activateVerifiedPluginComposition.mockResolvedValue({ ok: true, revision: 1 });
  mocks.installedWebPlugins.mockReturnValue([]);
  mocks.fetch.mockImplementation(async () =>
    Response.json({
      host: composition('f', 1),
      workspaces: [
        { id: 'workspace-one', webComposition: composition('e', 1) },
        { id: 'workspace-two', webComposition: composition('d', 1) },
      ],
    }),
  );
  mocks.startPluginDefinitions.mockReturnValue(vi.fn());
  mocks.startWebPlugins.mockReturnValue(vi.fn());
  vi.stubGlobal('document', {
    documentElement: { lang: '' },
    createElement: (tag: string) => fakeElement(tag),
    head: {
      append: (element: FakeElement) => insert(element, appended.length),
    },
  });
});

afterEach(() => {
  vi.unstubAllGlobals();
  vi.unstubAllEnvs();
  vi.useRealTimers();
});

const stops: (() => void)[] = [];
afterEach(() => {
  for (const stop of stops.splice(0)) stop();
});
async function start() {
  const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
  stops.push(stop);
  await refreshWebPluginCompositions();
  vi.clearAllMocks();
}

describe('backend template decision', () => {
  it('adopts the HTTP choice without a hub snapshot and keeps it through focus and reconnect', async () => {
    const initial = { id: 'fixture-template', mount: { scope: 'workspace', workspaceId: 'workspace-one' } };
    let decision = initial;
    let revision = 1;
    let reconnect!: () => void;
    mocks.fetch.mockImplementation(async () =>
      Response.json({
        template: decision,
        host: composition('f', 1),
        workspaces: [
          { id: 'workspace-one', webComposition: composition('e', revision) },
          { id: 'workspace-two', webComposition: composition('d', 1) },
        ],
      }),
    );
    const sendHubFrame = vi.fn();
    const stop = startSessionWebPluginRuntime({
      sendHubFrame,
      onHubConnected: (listener: () => void) => {
        reconnect = listener;
        return () => undefined;
      },
    } as unknown as WebPluginRuntime);
    stops.push(stop);
    await refreshWebPluginCompositions();
    expect(webPluginCompositionStore.state.template).toEqual(initial);
    expect(sendHubFrame).not.toHaveBeenCalled();
    expect(mocks.installSessionWebPlugins).not.toHaveBeenCalled();

    decision = { id: 'another-template', mount: { scope: 'workspace', workspaceId: 'workspace-two' } };
    await focusSessionWebPlugins('two', composition('a', 1), 'workspace-two');
    expect(webPluginCompositionStore.state.template).toEqual(initial);
    const mounts = mocks.installWorkspaceWebPlugins.mock.calls.length;
    revision = 2;
    reconnect();
    await refreshWebPluginCompositions();
    expect(webPluginCompositionStore.state.template).toEqual(initial);
    expect(mocks.installWorkspaceWebPlugins.mock.calls.length).toBeGreaterThan(mounts);

    await reloadWebTemplateDecision();
    expect(webPluginCompositionStore.state.template).toEqual(decision);
  });

  it('uses the existing global fallback when the server omits the decision', async () => {
    await start();
    expect(webPluginCompositionStore.state.template).toEqual({ mount: { scope: 'host' } });
    expect(mocks.fetch).not.toHaveBeenCalled();
  });

  it('reads the host template mount', async () => {
    mocks.fetch.mockResolvedValue(
      Response.json({
        template: { id: 'wire-template', mount: { scope: 'host' } },
        host: composition('f', 1),
        workspaces: [],
      }),
    );
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    stops.push(stop);
    await refreshWebPluginCompositions();
    expect(webPluginCompositionStore.state.template).toEqual({ id: 'wire-template', mount: { scope: 'host' } });
  });

  it('refuses the old composition property and template mount', async () => {
    mocks.fetch.mockResolvedValue(Response.json({ global: composition('f', 1), workspaces: [] }));
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    stops.push(stop);
    await expect(refreshWebPluginCompositions()).rejects.toThrow("The 'global' scope was renamed to 'host'");
    mocks.fetch.mockResolvedValue(
      Response.json({ template: { mount: { scope: 'global' } }, host: composition('f', 1), workspaces: [] }),
    );
    await expect(refreshWebPluginCompositions()).rejects.toThrow("The 'global' scope was renamed to 'host'");
  });

  it('refuses the retired global contribution key', async () => {
    const warn = vi.spyOn(defaultWebLogger, 'warn').mockImplementation(() => undefined);
    const tabs: never[] = [];
    slotPlugins = { fixture: { id: 'fixture', global: { tabs } } as unknown as WebPluginDefinition };
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    stops.push(stop);
    await refreshWebPluginCompositions();
    const installed = mocks.installHostWebPlugins.mock.calls.at(-1)?.[0] as WebPluginDefinition[] | undefined;
    expect(installed ?? []).toEqual([]);
    warn.mockRestore();
  });

  it.each([
    null,
    { id: 42, mount: { scope: 'host' } },
    { id: '', mount: { scope: 'host' } },
    { mount: { scope: 'workspace' } },
    { mount: { scope: 'workspace', workspaceId: '' } },
    { mount: { scope: 'session', workspaceId: 'workspace-one', sessionId: 'one' } },
  ])('rejects malformed template decisions instead of selecting from session state: %j', async (template) => {
    mocks.fetch.mockResolvedValue(Response.json({ template, workspaces: [] }));
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    stops.push(stop);
    await expect(refreshWebPluginCompositions()).rejects.toThrow('Invalid web template');
    expect(webPluginCompositionStore.state.template).toBeUndefined();
    expect(mocks.installHostWebPlugins).not.toHaveBeenCalled();
  });

  it('keeps the loaded choice and reports a failed explicit reload, then clears the error on success', async () => {
    await start();
    const initial = webPluginCompositionStore.state.template;
    mocks.fetch.mockRejectedValueOnce(new Error('reload unavailable'));
    await reloadWebTemplateDecision();
    expect(webPluginCompositionStore.state.template).toBe(initial);
    expect(webPluginCompositionStore.state.templateError).toBe('reload unavailable');
    expect(webPluginCompositionStore.state.phase).toBe('ready');
    await reloadWebTemplateDecision();
    expect(webPluginCompositionStore.state.templateError).toBeUndefined();
  });

  it('does not adopt a reload from a stopped runtime', async () => {
    await start();
    let respond!: (response: Response) => void;
    mocks.fetch.mockImplementationOnce(
      () =>
        new Promise<Response>((resolve) => {
          respond = resolve;
        }),
    );
    const pending = reloadWebTemplateDecision();
    stops.pop()?.();
    respond(Response.json({ template: { id: 'another-template', mount: { scope: 'host' } }, workspaces: [] }));
    await pending;
    expect(webPluginCompositionStore.state.template).toBeUndefined();
    expect(webPluginCompositionStore.state.phase).toBe('idle');
  });
});
describe('composition bootstrap recovery', () => {
  it('reports a failed bootstrap and retries the remote composition', async () => {
    mocks.fetch.mockRejectedValueOnce(new Error('tunnel closed'));
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    stops.push(stop);

    await vi.waitFor(() => expect(webPluginCompositionStore.state.phase).toBe('error'));
    expect(webPluginCompositionStore.state.error).toBe('tunnel closed');
    expect(webPluginMountState({ scope: 'host' })).toEqual({ phase: 'error', error: 'tunnel closed' });
    expect(webPluginMountState({ scope: 'workspace', workspaceId: 'workspace-one' })).toEqual({
      phase: 'error',
      error: 'tunnel closed',
    });

    await retryWebPluginCompositions();

    expect(webPluginCompositionStore.state.phase).toBe('ready');
    expect(webPluginMountState({ scope: 'host' })).toEqual({ phase: 'ready' });
    expect(mocks.installHostWebPlugins).toHaveBeenCalled();
  });

  it('recovers a failed bootstrap when the hub reconnects', async () => {
    let reconnect!: () => void;
    mocks.fetch.mockRejectedValueOnce(new Error('bridge unavailable'));
    const stop = startSessionWebPluginRuntime({
      onHubConnected: (listener: () => void) => {
        reconnect = listener;
        return () => undefined;
      },
    } as unknown as WebPluginRuntime);
    stops.push(stop);

    await vi.waitFor(() => expect(webPluginCompositionStore.state.phase).toBe('error'));
    reconnect();
    await vi.waitFor(() => expect(webPluginCompositionStore.state.phase).toBe('ready'));

    expect(mocks.fetch).toHaveBeenCalledTimes(2);
  });

  it('keeps the running plugins when a changed composition fails, then swaps in the next good one', async () => {
    let reconnect!: () => void;
    const stopFirst = vi.fn();
    mocks.startPluginDefinitions.mockReturnValueOnce(stopFirst);
    const stop = startSessionWebPluginRuntime({
      onHubConnected: (listener: () => void) => {
        reconnect = listener;
        return () => undefined;
      },
    } as unknown as WebPluginRuntime);
    stops.push(stop);
    await vi.waitFor(() => expect(webPluginCompositionStore.state.phase).toBe('ready'));
    mocks.installHostWebPlugins.mockClear();

    const next = (revision: number) =>
      Response.json({
        host: composition('f', revision),
        workspaces: [{ id: 'workspace-one', webComposition: composition('e', 1) }],
      });
    mocks.fetch.mockImplementation(async () => next(2));
    mocks.activateVerifiedPluginComposition.mockRejectedValueOnce(new Error('bad plugin'));
    reconnect();
    await vi.waitFor(() => expect(webPluginMountState({ scope: 'host' }).phase).toBe('error'));
    expect(stopFirst).not.toHaveBeenCalled();
    expect(mocks.installHostWebPlugins).not.toHaveBeenCalled();

    mocks.fetch.mockImplementation(async () => next(3));
    reconnect();
    await vi.waitFor(() => expect(webPluginMountState({ scope: 'host' }).phase).toBe('ready'));
    expect(stopFirst).toHaveBeenCalledOnce();
    expect(mocks.installHostWebPlugins).toHaveBeenCalledOnce();
  });

  it('finishes the runtime teardown when a mount stop throws', async () => {
    mocks.startPluginDefinitions.mockReturnValueOnce(() => {
      throw new Error('stop broke');
    });
    const logged = vi.spyOn(defaultWebLogger, 'error').mockImplementation(() => undefined);
    const stop = startSessionWebPluginRuntime({
      onHubConnected: () => () => undefined,
    } as unknown as WebPluginRuntime);
    await vi.waitFor(() => expect(webPluginCompositionStore.state.phase).toBe('ready'));
    expect(stop).not.toThrow();
    expect(webPluginCompositionStore.state.phase).toBe('idle');
    expect(mocks.installHostWebPlugins).toHaveBeenLastCalledWith([]);
    expect(logged).toHaveBeenCalledWith('Po web plugins did not stop cleanly.', expect.any(Error));
    logged.mockRestore();
  });
  it('restores the requested session composition after a mount failure', async () => {
    await start();
    slotPlugins = { fixture: { id: 'fixture', session: {} } };
    mocks.activateVerifiedPluginComposition.mockRejectedValueOnce(new Error('asset unavailable'));

    await expect(focusSessionWebPlugins('one', composition('a', 1), 'workspace-one')).rejects.toThrow(
      'asset unavailable',
    );
    expect(webPluginMountState({ scope: 'session', workspaceId: 'workspace-one', sessionId: 'one' }).phase).toBe(
      'error',
    );

    await retryWebPluginCompositions();

    expect(webPluginCompositionStore.state.phase).toBe('ready');
    expect(mocks.installSessionWebPlugins).toHaveBeenCalledWith('one', expect.anything(), 'workspace-one');
  });
});

describe('stopped session compositions', () => {
  it('clears route focus without destroying a mounted session and refuses unscoped focus', async () => {
    await start();
    await focusSessionWebPlugins('one', composition('a', 1), 'workspace-one');
    const mounted = mocks.startPluginDefinitions.mock.results[0]!.value;
    await focusSessionWebPlugins(null, undefined);
    expect(mocks.activateWebPluginSession).toHaveBeenLastCalledWith(null);
    expect(mounted).not.toHaveBeenCalled();
    expect(mocks.removeSessionWebPlugins).not.toHaveBeenCalled();
    await expect(focusSessionWebPlugins('unscoped', composition('a', 1))).rejects.toThrow('no workspace identity');
    expect(webPluginCompositionStore.state.mounts['session:unscoped']).toEqual({
      phase: 'error',
      error: "Session 'unscoped' has no workspace identity.",
    });
    expect(mocks.startPluginDefinitions).toHaveBeenCalledOnce();
  });
  it('uses the verified workspace without loading live session plugins', async () => {
    await start();
    await focusSessionWebPlugins('stopped', null, 'workspace-one');
    expect(mocks.activateVerifiedPluginComposition).not.toHaveBeenCalled();
    expect(mocks.startPluginDefinitions).not.toHaveBeenCalled();
    expect(mocks.installSessionWebPlugins).toHaveBeenCalledExactlyOnceWith('stopped', [], 'workspace-one');
    expect(webPluginMountState({ scope: 'session', workspaceId: 'workspace-one', sessionId: 'stopped' })).toEqual({
      phase: 'ready',
    });
    await retryWebPluginCompositions();
    expect(webPluginMountState({ scope: 'session', workspaceId: 'workspace-one', sessionId: 'stopped' })).toEqual({
      phase: 'ready',
    });
  });

  it('keeps saved sidebar surfaces without commands or startup until the same composition wakes', async () => {
    await start();
    const session = {
      start: vi.fn(),
      activitySections: [],
      paletteCommands: [{ id: 'plan', title: 'Plan', run: vi.fn() }],
      leaderBindings: [{ id: 'plan.toggle', path: [{ key: 'p', label: 'plan' }], command: 'mode plan' }],
    };
    slotPlugins.fixture = { id: 'fixture', session };
    const saved = composition('a', 1);
    await focusSessionWebPlugins('one', saved, 'workspace-one', undefined, true);
    await retryWebPluginCompositions();
    expect(mocks.startPluginDefinitions).not.toHaveBeenCalled();
    expect(mocks.installSessionWebPlugins).toHaveBeenLastCalledWith(
      'one',
      [{ id: 'fixture', activitySections: [] }],
      'workspace-one',
    );
    await focusSessionWebPlugins('one', saved, 'workspace-one');
    expect(mocks.startPluginDefinitions).toHaveBeenCalledOnce();
    expect(mocks.installSessionWebPlugins).toHaveBeenLastCalledWith(
      'one',
      [{ id: 'fixture', ...session }],
      'workspace-one',
    );
  });

  it('unmounts a stopped session and verifies its composition again on wake', async () => {
    await start();
    const stop = vi.fn();
    mocks.startPluginDefinitions.mockReturnValue(stop);
    await focusSessionWebPlugins('one', composition('a', 1, ['/style.css']), 'workspace-one');
    await focusSessionWebPlugins('one', null, 'workspace-one');
    expect(stop).toHaveBeenCalledOnce();
    expect(appended.filter((element) => element.tag === 'link').every((element) => element.removed)).toBe(true);
    const writes = vi.fn();
    const subscription = webPluginCompositionStore.subscribe(writes);
    await focusSessionWebPlugins('one', null, 'workspace-one');
    expect(writes).not.toHaveBeenCalled();
    subscription.unsubscribe();
    await focusSessionWebPlugins('one', composition('a', 1), 'workspace-one');
    expect(mocks.activateVerifiedPluginComposition).toHaveBeenCalledTimes(2);
  });

  it('keeps unchanged workspace mounts ready through a refresh', async () => {
    await start();
    const phases: (string | undefined)[] = [];
    const subscription = webPluginCompositionStore.subscribe(() =>
      phases.push(webPluginMountState({ scope: 'workspace', workspaceId: 'workspace-one' }).phase),
    );
    await refreshWebPluginCompositions();
    subscription.unsubscribe();
    expect(phases).not.toContain('loading');
  });
  it('does not resurrect a live plugin after the session stops during verification', async () => {
    await start();
    let finish!: () => void;
    mocks.activateVerifiedPluginComposition.mockReturnValueOnce(
      new Promise((resolve) => {
        finish = () => resolve({ ok: true, revision: 1 });
      }),
    );
    const pending = focusSessionWebPlugins('one', composition('a', 1), 'workspace-one');
    await vi.waitFor(() => expect(mocks.activateVerifiedPluginComposition).toHaveBeenCalledOnce());
    await focusSessionWebPlugins('one', null, 'workspace-one');
    finish();
    await pending;
    expect(mocks.startPluginDefinitions).not.toHaveBeenCalled();
    expect(mocks.installSessionWebPlugins).toHaveBeenCalledExactlyOnceWith('one', [], 'workspace-one');
    expect(webPluginMountState({ scope: 'session', workspaceId: 'workspace-one', sessionId: 'one' })).toEqual({
      phase: 'ready',
    });
  });

  it('keeps missing live compositions as session errors without poisoning bootstrap state', async () => {
    await start();
    await expect(focusSessionWebPlugins('broken', undefined, 'workspace-one')).rejects.toThrow(
      'No synchronized web composition',
    );
    expect(webPluginCompositionStore.state.phase).toBe('ready');
    expect(webPluginMountState({ scope: 'session', workspaceId: 'workspace-one', sessionId: 'broken' }).phase).toBe(
      'error',
    );
    await focusSessionWebPlugins('healthy', composition('b', 1), 'workspace-two');
    expect(webPluginMountState({ scope: 'session', workspaceId: 'workspace-two', sessionId: 'healthy' })).toEqual({
      phase: 'ready',
    });
  });
});

describe('three-level web plugin mounts', () => {
  it('fails closed on worker control timeout, then retries and reuses the verified shell', async () => {
    vi.useFakeTimers();
    vi.stubGlobal('location', { hostname: 'localhost' });
    const serviceWorker = {
      controller: null as object | null,
      register: vi.fn().mockResolvedValue({}),
      addEventListener: vi.fn(),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal('navigator', { serviceWorker });
    mocks.fetch.mockImplementation(async () =>
      Response.json({
        shell: { publicKey: 'control-timeout-key', revision: 1 },
        host: composition('f', 1),
        workspaces: [],
      }),
    );
    stops.push(startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime));
    const refused = expect(refreshWebPluginCompositions()).rejects.toThrow('did not take control');
    await vi.advanceTimersByTimeAsync(10_000);
    await refused;
    expect(mocks.installHostWebPlugins).not.toHaveBeenCalled();
    expect(serviceWorker.removeEventListener).toHaveBeenCalledWith('controllerchange', expect.any(Function));
    serviceWorker.controller = {};
    await retryWebPluginCompositions();
    await refreshWebPluginCompositions();
    expect(webPluginCompositionStore.state.phase).toBe('ready');
    expect(mocks.activateVerifiedBundle).toHaveBeenCalledTimes(2);
    expect(mocks.installHostWebPlugins).toHaveBeenCalledOnce();
  });

  it('loads development compositions through the verified worker asset URLs', async () => {
    vi.stubEnv('VITE_PO_PLUGIN_PUBLIC_KEY', 'development-signing-key');
    vi.stubGlobal('location', { hostname: 'localhost' });
    const register = vi.fn().mockResolvedValue({});
    vi.stubGlobal('navigator', { serviceWorker: { register, controller: {} } });
    stops.push(startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime));
    await refreshWebPluginCompositions();
    expect(register).toHaveBeenCalledWith('/sw.js?development=1', { scope: '/' });
    expect(mocks.importSlotEntry).toHaveBeenCalledTimes(3);
    expect(mocks.importSlotEntry.mock.calls.every((call) => String(call[0]).startsWith('/verified-plugins/'))).toBe(
      true,
    );
    expect(mocks.activateVerifiedPluginComposition).toHaveBeenCalledTimes(3);
  });

  it.each(['script', 'style'])('discards a removed session while its %s is loading', async (phase) => {
    await start();
    automaticScriptLoad = phase !== 'script';
    automaticStyleLoad = phase !== 'style';
    const descriptor = composition('a', 1, ['/style.css']);
    const pending = focusSessionWebPlugins('one', descriptor, 'workspace-one');
    const style = () => appended.find((element) => element.href.startsWith(descriptor.verifiedAssetBaseUrl));
    const script = () => pendingImports.find((entry) => entry.url.startsWith(descriptor.verifiedAssetBaseUrl));
    await vi.waitFor(() => expect(phase === 'script' ? script() : style()).toBeDefined());
    removeSessionWebPluginRuntime('one');
    if (phase === 'script') script()!.release();
    else style()!.dispatch('load');
    await pending;
    if (phase === 'style') expect(style()!.removed).toBe(true);
    else expect(style()).toBeUndefined();
    expect(mocks.startPluginDefinitions).not.toHaveBeenCalled();
    expect(webPluginCompositionStore.state.mounts['session:one']).toBeUndefined();
  });

  it('cleans prepared styles when plugin startup throws and admits a later retry', async () => {
    await start();
    mocks.startPluginDefinitions.mockImplementationOnce(() => {
      throw new Error('startup refused');
    });
    await expect(focusSessionWebPlugins('one', composition('a', 1, ['/style.css']), 'workspace-one')).rejects.toThrow(
      'startup refused',
    );
    expect(appended.filter((element) => element.tag === 'link').every((element) => element.removed)).toBe(true);
    expect(webPluginCompositionStore.state.mounts['session:one']).toEqual({ phase: 'error', error: 'startup refused' });
    await retryWebPluginCompositions();
    expect(webPluginCompositionStore.state.mounts['session:one']).toEqual({ phase: 'ready' });
  });
  it('pins the local signed shell before mounting its plugins', async () => {
    const register = vi.fn().mockResolvedValue({});
    vi.stubGlobal('location', { hostname: '127.0.0.1' });
    const serviceWorker = {
      register,
      controller: null as object | null,
      addEventListener: vi.fn((_type: string, listener: () => void) => {
        queueMicrotask(() => {
          serviceWorker.controller = {};
          listener();
        });
      }),
      removeEventListener: vi.fn(),
    };
    vi.stubGlobal('navigator', { serviceWorker });
    mocks.fetch.mockImplementation(async () =>
      Response.json({
        shell: { publicKey: 'local-signing-key', revision: 7 },
        host: composition('f', 1),
        workspaces: [],
      }),
    );
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    stops.push(stop);

    await refreshWebPluginCompositions();

    expect(register).toHaveBeenCalledWith('/sw.js', { scope: '/' });
    expect(mocks.activateVerifiedBundle).toHaveBeenCalledWith({
      publicKey: 'local-signing-key',
      minimumRevision: 7,
    });
    expect(mocks.activateVerifiedBundle.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.activateVerifiedPluginComposition.mock.invocationCallOrder[0]!,
    );
    expect(serviceWorker.removeEventListener).toHaveBeenCalledWith('controllerchange', expect.any(Function));
    expect(mocks.installHostWebPlugins).toHaveBeenCalled();
  });

  it('does not accept a shell signing key from a remote origin', async () => {
    vi.stubGlobal('location', { hostname: 'po.example.test' });
    mocks.fetch.mockImplementation(async () =>
      Response.json({
        shell: { publicKey: 'untrusted-response', revision: 7 },
        host: composition('f', 1),
        workspaces: [],
      }),
    );
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    stops.push(stop);

    await refreshWebPluginCompositions();

    expect(mocks.activateVerifiedBundle).not.toHaveBeenCalled();
    expect(mocks.installHostWebPlugins).toHaveBeenCalled();
  });

  it('refuses local plugins when the signed shell cannot be verified', async () => {
    vi.stubGlobal('location', { hostname: 'localhost' });
    vi.stubGlobal('navigator', { serviceWorker: { register: vi.fn().mockResolvedValue({}), controller: {} } });
    mocks.activateVerifiedBundle.mockResolvedValue({ ok: false, code: 'signature', message: 'Invalid signature' });
    mocks.fetch.mockImplementation(async () =>
      Response.json({
        shell: { publicKey: 'refused-signing-key', revision: 8 },
        host: composition('f', 1),
        workspaces: [],
      }),
    );
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    stops.push(stop);

    await expect(refreshWebPluginCompositions()).rejects.toThrow('Invalid signature');
    expect(mocks.activateVerifiedPluginComposition).not.toHaveBeenCalled();
    expect(webPluginMountState({ scope: 'host' })).toEqual({
      phase: 'error',
      error: expect.stringContaining('Invalid signature'),
    });
  });

  it('isolates global settings from background workspace CSS and restores focused session styles', async () => {
    mocks.fetch.mockImplementation(async () =>
      Response.json({
        host: composition('f', 1, ['/global.css']),
        workspaces: [
          { id: 'workspace-one', webComposition: composition('e', 1, ['/one.css']) },
          { id: 'workspace-two', webComposition: composition('d', 1, ['/two.css']) },
        ],
      }),
    );
    await start();
    const styles = () => appended.filter((element) => element.tag === 'link' && !element.removed);
    const enabled = () =>
      styles()
        .filter((element) => element.media === 'all')
        .map((element) => element.dataset.poPluginComposition);
    expect(enabled()).toEqual([composition('f', 1).id]);
    const stopPlugin = vi.fn();
    mocks.startPluginDefinitions.mockReturnValue(stopPlugin);
    await focusSessionWebPlugins('one', composition('a', 1, ['/session.css']), 'workspace-one');
    expect(enabled()).toEqual([composition('f', 1).id]);

    focusWebPluginStyles({ scope: 'session', workspaceId: 'workspace-one', sessionId: 'one' });
    expect(enabled()).toEqual([composition('f', 1).id, composition('a', 1).id, composition('e', 1).id]);
    focusWebPluginStyles({ scope: 'workspace', workspaceId: 'workspace-two' });
    expect(enabled()).toEqual([composition('f', 1).id, composition('d', 1).id]);
    // A server-chosen app from another workspace keeps its CSS, appended last so its layout wins.
    focusWebPluginStyles(
      { scope: 'session', workspaceId: 'workspace-one', sessionId: 'one' },
      { scope: 'workspace', workspaceId: 'workspace-two' },
    );
    expect(enabled()).toEqual([
      composition('f', 1).id,
      composition('a', 1).id,
      composition('e', 1).id,
      composition('d', 1).id,
    ]);
    // Same workspace for route and app: one copy, still after the session contribution.
    focusWebPluginStyles(
      { scope: 'session', workspaceId: 'workspace-one', sessionId: 'one' },
      { scope: 'workspace', workspaceId: 'workspace-one' },
    );
    expect(enabled()).toEqual([composition('f', 1).id, composition('a', 1).id, composition('e', 1).id]);
    // Settings (global route) still shows the launch workspace app's CSS.
    focusWebPluginStyles({ scope: 'host' }, { scope: 'workspace', workspaceId: 'workspace-two' });
    expect(enabled()).toEqual([composition('f', 1).id, composition('d', 1).id]);
    focusWebPluginStyles({ scope: 'host' });
    await refreshWebPluginCompositions();
    expect(enabled()).toEqual([composition('f', 1).id]);
    focusWebPluginStyles({ scope: 'session', workspaceId: 'workspace-one', sessionId: 'one' });
    expect(enabled()).toEqual([composition('f', 1).id, composition('a', 1).id, composition('e', 1).id]);
    expect(styles()).toHaveLength(4);
    expect(stopPlugin).not.toHaveBeenCalled();
    expect(mocks.installSessionWebPlugins).toHaveBeenCalledOnce();
  });

  it('switches sessions without moving stylesheets already in cascade order', async () => {
    mocks.fetch.mockImplementation(async () =>
      Response.json({
        host: composition('f', 1, ['/global.css']),
        workspaces: [{ id: 'workspace-one', webComposition: composition('e', 1, ['/one.css']) }],
      }),
    );
    await start();
    await focusSessionWebPlugins('one', composition('a', 1, ['/a.css']), 'workspace-one');
    await focusSessionWebPlugins('two', composition('b', 1, ['/b.css']), 'workspace-one');
    const one = { scope: 'session', workspaceId: 'workspace-one', sessionId: 'one' } as const;
    const two = { scope: 'session', workspaceId: 'workspace-one', sessionId: 'two' } as const;
    focusWebPluginStyles(one);
    focusWebPluginStyles(two);
    const links = appended.filter((element) => element.tag === 'link' && !element.removed);
    const before = links.map((element) => element.inserts);
    // Each switch after the first visits: a moved <link> would paint a frame without its sheet.
    for (const mount of [one, two, one, two]) focusWebPluginStyles(mount);
    expect(links.map((element) => element.inserts)).toEqual(before);
    const enabled = links
      .filter((element) => element.media === 'all')
      .map((element) => element.dataset.poPluginComposition);
    expect(enabled).toEqual([composition('f', 1).id, composition('b', 1).id, composition('e', 1).id]);
  });

  it('applies the visible scope when a background stylesheet finishes loading', async () => {
    await start();
    automaticStyleLoad = false;
    focusWebPluginStyles({ scope: 'session', workspaceId: 'workspace-one', sessionId: 'one' });
    const pending = focusSessionWebPlugins('one', composition('a', 1, ['/session.css']), 'workspace-one');
    await vi.waitFor(() => expect(appended.some((element) => element.tag === 'link')).toBe(true));
    focusWebPluginStyles({ scope: 'host' });
    const style = appended.find((element) => element.tag === 'link')!;
    style.dispatch('load');
    await pending;
    expect(style.media).toBe('not all');
    expect(style.removed).toBe(false);
    focusWebPluginStyles({ scope: 'session', workspaceId: 'workspace-one', sessionId: 'one' });
    expect(style.media).toBe('all');
  });

  it('mounts global and both workspaces without any live session', async () => {
    const fixture = { id: 'fixture', host: {}, workspace: {} };
    slotPlugins = { fixture };
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    stops.push(stop);
    await refreshWebPluginCompositions();
    expect(mocks.installHostWebPlugins).toHaveBeenCalledWith([fixture]);
    expect(mocks.installWorkspaceWebPlugins).toHaveBeenCalledWith('workspace-one', [fixture]);
    expect(mocks.installWorkspaceWebPlugins).toHaveBeenCalledWith('workspace-two', [fixture]);
    expect(mocks.installSessionWebPlugins).not.toHaveBeenCalled();
  });

  it('imports each slot entry of a mount in order and installs its webPlugin exports', async () => {
    const alpha = { id: 'alpha', host: {}, workspace: {} };
    const beta = { id: 'beta', host: {}, workspace: {} };
    slotPlugins = { 'alpha-1111': alpha, 'beta-2222': beta };
    mocks.fetch.mockResolvedValue(
      Response.json({ host: composition('f', 1, [], ['alpha-1111', 'beta-2222']), workspaces: [] }),
    );
    await start();
    // start() cleared the mocks, so read the imports of a fresh refresh.
    mocks.fetch.mockResolvedValue(
      Response.json({ host: composition('f', 2, [], ['alpha-1111', 'beta-2222']), workspaces: [] }),
    );
    await refreshWebPluginCompositions();
    const base = '/verified-plugins/' + 'f'.repeat(64) + '/2';
    expect(mocks.importSlotEntry.mock.calls).toEqual([[`${base}/slots/alpha-1111.js`], [`${base}/slots/beta-2222.js`]]);
    expect(mocks.installHostWebPlugins).toHaveBeenCalledWith([alpha, beta]);
    expect(mocks.setWebPluginLoadDiagnostics).toHaveBeenCalledWith({ scope: 'host' }, []);
  });

  it('records a slot that fails to load and still mounts the slots before it', async () => {
    const alpha = { id: 'alpha', host: {}, workspace: {} };
    slotPlugins = { alpha };
    mocks.fetch.mockResolvedValue(
      Response.json({ host: composition('f', 1, [], ['alpha', 'broken']), workspaces: [] }),
    );
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    stops.push(stop);
    await refreshWebPluginCompositions();
    expect(mocks.installHostWebPlugins).toHaveBeenCalledWith([alpha]);
    expect(mocks.setWebPluginLoadDiagnostics).toHaveBeenCalledWith({ scope: 'host' }, [
      {
        pluginId: 'broken',
        kind: 'slot-load-failed',
        message: expect.stringContaining('/slots/broken.js'),
      },
    ]);
    expect(mocks.startPluginDefinitions).toHaveBeenCalledWith(
      [expect.objectContaining({ id: 'alpha' })],
      expect.anything(),
      undefined,
      expect.objectContaining({ publish: expect.any(Array) }),
    );
    expect(webPluginMountState({ scope: 'host' })).toEqual({ phase: 'ready' });
  });

  it('records a slot entry without a webPlugin export as a load failure', async () => {
    mocks.importSlotEntry.mockResolvedValue({});
    mocks.fetch.mockResolvedValue(Response.json({ host: composition('f', 1), workspaces: [] }));
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    stops.push(stop);
    await refreshWebPluginCompositions();
    expect(mocks.installHostWebPlugins).toHaveBeenCalledWith([]);
    expect(mocks.setWebPluginLoadDiagnostics).toHaveBeenCalledWith({ scope: 'host' }, [
      expect.objectContaining({ pluginId: 'fixture', message: expect.stringContaining('exported no webPlugin') }),
    ]);
  });

  it('runs and styles only the plugins each mount names out of the shared build', async () => {
    const alpha = { id: 'alpha', host: {}, workspace: {} };
    const beta = { id: 'beta', host: {}, workspace: {} };
    slotPlugins = { alpha, beta };
    mocks.fetch.mockImplementation(async () =>
      Response.json({
        host: composition('f', 1, ['/assets/alpha-1111.css'], ['alpha']),
        workspaces: [{ id: 'workspace-one', webComposition: composition('f', 1, ['/assets/beta-2222.css'], ['beta']) }],
      }),
    );
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    stops.push(stop);
    await refreshWebPluginCompositions();
    expect(mocks.installHostWebPlugins).toHaveBeenCalledWith([alpha]);
    expect(mocks.installWorkspaceWebPlugins).toHaveBeenCalledWith('workspace-one', [beta]);
    const styles = appended.filter((element) => element.tag === 'link');
    expect(styles.map((style) => style.href).sort()).toEqual([
      '/verified-plugins/' + 'f'.repeat(64) + '/1/assets/alpha-1111.css',
      '/verified-plugins/' + 'f'.repeat(64) + '/1/assets/beta-2222.css',
    ]);
    focusWebPluginStyles({ scope: 'host' });
    expect(styles.find((style) => style.href.endsWith('beta-2222.css'))?.media).toBe('not all');
    expect(styles.find((style) => style.href.endsWith('alpha-1111.css'))?.media).toBe('all');
  });

  it('finishes healthy workspaces and their session focus when another workspace fails', async () => {
    mocks.activateVerifiedPluginComposition.mockImplementation(async (entry: SessionWebComposition) => {
      if (entry.id === composition('e', 1).id) throw new Error('workspace-one unavailable');
      return { ok: true, revision: entry.revision };
    });
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    stops.push(stop);
    const focused = focusSessionWebPlugins('two', composition('b', 1), 'workspace-two');

    await expect(refreshWebPluginCompositions()).rejects.toThrow('workspace-one unavailable');
    await expect(focused).resolves.toBeUndefined();

    expect(webPluginMountState({ scope: 'host' })).toEqual({ phase: 'ready' });
    expect(webPluginMountState({ scope: 'workspace', workspaceId: 'workspace-one' })).toEqual({
      phase: 'error',
      error: 'workspace-one unavailable',
    });
    expect(webPluginMountState({ scope: 'session', workspaceId: 'workspace-two', sessionId: 'two' })).toEqual({
      phase: 'ready',
    });
    await expect(retryWebPluginCompositions()).resolves.toBeUndefined();
    expect(mocks.installSessionWebPlugins).toHaveBeenCalledWith('two', expect.anything(), 'workspace-two');
  });

  it('mounts a sandboxed workspace with no host plugins, so its container sessions mount', async () => {
    mocks.fetch.mockResolvedValue(
      Response.json({ host: composition('f', 1), workspaces: [{ id: 'boxed', webComposition: null }] }),
    );
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    stops.push(stop);
    await refreshWebPluginCompositions();
    expect(webPluginMountState({ scope: 'workspace', workspaceId: 'boxed' })).toEqual({ phase: 'ready' });
    expect(mocks.installWorkspaceWebPlugins).toHaveBeenCalledWith('boxed', []);

    await focusSessionWebPlugins('mirror', composition('b', 1), 'boxed');
    expect(webPluginMountState({ scope: 'session', workspaceId: 'boxed', sessionId: 'mirror' })).toEqual({
      phase: 'ready',
    });
    expect(mocks.installSessionWebPlugins).toHaveBeenCalledWith('mirror', expect.anything(), 'boxed');
  });

  it('removes readiness for a workspace removed from the composition catalog', async () => {
    await start();
    mocks.fetch.mockResolvedValue(Response.json({ host: composition('f', 1), workspaces: [] }));
    await refreshWebPluginCompositions();
    expect(mocks.removeWorkspaceWebPlugins).toHaveBeenCalledWith('workspace-one');
    expect(webPluginMountState({ scope: 'workspace', workspaceId: 'workspace-one' })).toEqual({
      phase: 'error',
      error: expect.stringContaining('workspace-one'),
    });
  });

  it('does not install metadata returned after its runtime has stopped', async () => {
    let respond!: (response: Response) => void;
    mocks.fetch.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        respond = resolve;
      }),
    );
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    const pending = refreshWebPluginCompositions();
    stop();
    await start();
    respond(Response.json({ host: composition('a', 9), workspaces: [] }));
    await pending;
    expect(mocks.activateVerifiedPluginComposition).not.toHaveBeenCalled();
    expect(webPluginMountState({ scope: 'host' })).toEqual({ phase: 'ready' });
  });
  it('publishes a mount only after its verified composition is installed', async () => {
    slotPlugins = { fixture: { id: 'fixture', host: {}, workspace: {}, session: {} } };
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    stops.push(stop);

    await refreshWebPluginCompositions();

    expect(webPluginMountState({ scope: 'host' })).toEqual({ phase: 'ready' });
    expect(webPluginMountState({ scope: 'workspace', workspaceId: 'workspace-one' })).toEqual({ phase: 'ready' });
    expect(webPluginMountState({ scope: 'session', workspaceId: 'workspace-one', sessionId: 'one' })).toEqual({
      phase: 'loading',
    });

    await focusSessionWebPlugins('one', composition('a', 1), 'workspace-one');

    expect(webPluginMountState({ scope: 'session', workspaceId: 'workspace-one', sessionId: 'one' })).toEqual({
      phase: 'ready',
    });
  });

  it('keeps a session pending until both its script and stylesheet finish loading', async () => {
    await start();
    automaticScriptLoad = false;
    automaticStyleLoad = false;
    const mount = { scope: 'session' as const, workspaceId: 'workspace-one', sessionId: 'one' };
    focusWebPluginStyles(mount);
    const pending = focusSessionWebPlugins('one', composition('a', 1, ['/style.css']), 'workspace-one');
    await vi.waitFor(() => expect(pendingImports.some((entry) => entry.url.includes('a'.repeat(64)))).toBe(true));
    expect(webPluginMountState(mount)).toEqual({ phase: 'loading' });
    expect(appended.some((element) => element.tag === 'link')).toBe(false);
    pendingImports.find((entry) => entry.url.includes('a'.repeat(64)))!.release();
    await vi.waitFor(() => expect(appended.some((element) => element.tag === 'link')).toBe(true));
    const style = appended.find((element) => element.tag === 'link')!;
    expect(style.media).toBe('not all');
    expect(webPluginMountState(mount)).toEqual({ phase: 'loading' });
    expect(mocks.installSessionWebPlugins).not.toHaveBeenCalled();
    style.dispatch('load');
    await pending;
    expect(style.media).toBe('all');
    expect(webPluginMountState(mount)).toEqual({ phase: 'ready' });
  });
  it('does not borrow the shell composition for a missing session descriptor', async () => {
    await start();
    await expect(focusSessionWebPlugins('one', undefined, 'workspace-one')).rejects.toThrow('No synchronized');
    expect(mocks.installSessionWebPlugins).not.toHaveBeenCalled();
  });
  it('keeps independent session runtimes mounted across focus changes', async () => {
    await start();
    const stopPlugin = vi.fn();
    mocks.startPluginDefinitions.mockReturnValue(stopPlugin);
    slotPlugins = { fixture: { id: 'fixture', host: { paletteCommands: [] }, session: { tabs: [] } } };
    await focusSessionWebPlugins('one', composition('a', 1, ['/style.css']), 'workspace-one');
    await focusSessionWebPlugins('two', composition('b', 1), 'workspace-two');
    await focusSessionWebPlugins('one', composition('a', 1, ['/style.css']), 'workspace-one');
    expect(stopPlugin).not.toHaveBeenCalled();
    expect(mocks.installSessionWebPlugins).toHaveBeenCalledTimes(2);
    expect(mocks.installSessionWebPlugins).toHaveBeenCalledWith('one', [{ id: 'fixture', tabs: [] }], 'workspace-one');
    expect(mocks.installSessionWebPlugins).toHaveBeenCalledWith('two', [{ id: 'fixture', tabs: [] }], 'workspace-two');
    expect(mocks.startPluginDefinitions).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ mount: { scope: 'session', sessionId: 'one', workspaceId: 'workspace-one' } }),
      undefined,
      expect.objectContaining({ publish: expect.any(Array) }),
    );
    removeSessionWebPluginRuntime('one');
    expect(stopPlugin).toHaveBeenCalledTimes(1);
    expect(appended.filter((element) => element.tag === 'link').every((element) => element.removed)).toBe(true);
  });

  it('does not rewrite mount state when the focused session is unchanged', async () => {
    await start();
    await focusSessionWebPlugins('one', composition('a', 1), 'workspace-one');
    const writes = vi.fn();
    const subscription = webPluginCompositionStore.subscribe(writes);
    try {
      const first = focusSessionWebPlugins('one', composition('a', 1), 'workspace-one');
      const second = focusSessionWebPlugins('one', composition('a', 1), 'workspace-one');
      expect(second).toBe(first);
      await second;
    } finally {
      subscription.unsubscribe();
    }
    expect(writes).not.toHaveBeenCalled();
    expect(mocks.installSessionWebPlugins).toHaveBeenCalledTimes(1);
    expect(mocks.activateWebPluginSession).toHaveBeenLastCalledWith('one');
  });

  it('remounts an unchanged focus after a revision change, removal or runtime restart', async () => {
    await start();
    await focusSessionWebPlugins('one', composition('a', 1), 'workspace-one');
    await focusSessionWebPlugins('one', composition('a', 2), 'workspace-one');
    expect(mocks.installSessionWebPlugins).toHaveBeenCalledTimes(2);

    removeSessionWebPluginRuntime('one');
    await focusSessionWebPlugins('one', composition('a', 2), 'workspace-one');
    expect(mocks.installSessionWebPlugins).toHaveBeenCalledTimes(3);

    for (const stop of stops.splice(0)) stop();
    await start();
    await focusSessionWebPlugins('one', composition('a', 2), 'workspace-one');
    expect(mocks.installSessionWebPlugins).toHaveBeenCalledTimes(1);
  });

  it('keeps a mounted generation when replacement verification fails', async () => {
    await start();
    const stopPlugin = vi.fn();
    mocks.startPluginDefinitions.mockReturnValue(stopPlugin);
    await focusSessionWebPlugins('one', composition('a', 1), 'workspace-one');
    mocks.activateVerifiedPluginComposition.mockResolvedValue({
      ok: false,
      code: 'signature',
      message: 'Invalid signature',
    });
    await expect(focusSessionWebPlugins('one', composition('b', 2), 'workspace-one')).rejects.toThrow('signature');
    expect(stopPlugin).not.toHaveBeenCalled();
    expect(mocks.installSessionWebPlugins).toHaveBeenCalledTimes(1);
  });

  it('removes prepared styles and refuses a broken composition', async () => {
    await start();
    styleFailure = true;
    await expect(focusSessionWebPlugins('one', composition('a', 1, ['/style.css']), 'workspace-one')).rejects.toThrow(
      'style',
    );
    expect(mocks.installSessionWebPlugins).not.toHaveBeenCalled();
    expect(appended.filter((element) => element.tag === 'link').every((element) => element.removed)).toBe(true);
  });

  it('fails the whole mount when its verified activation is refused', async () => {
    await start();
    mocks.activateVerifiedPluginComposition.mockResolvedValue({ ok: false, code: 'asset-unknown', message: 'Unknown' });
    await expect(focusSessionWebPlugins('one', composition('a', 1), 'workspace-one')).rejects.toThrow('asset-unknown');
    expect(mocks.importSlotEntry).not.toHaveBeenCalled();
    expect(mocks.installSessionWebPlugins).not.toHaveBeenCalled();
    expect(webPluginMountState({ scope: 'session', workspaceId: 'workspace-one', sessionId: 'one' })).toEqual({
      phase: 'error',
      error: expect.stringContaining('asset-unknown'),
    });
  });

  it('does not resurrect a session removed during verification', async () => {
    await start();
    let resolve!: (result: { ok: true }) => void;
    mocks.activateVerifiedPluginComposition.mockReturnValue(
      new Promise((done) => {
        resolve = done;
      }),
    );
    const pending = focusSessionWebPlugins('one', composition('a', 1), 'workspace-one');
    await vi.waitFor(() => expect(mocks.activateVerifiedPluginComposition).toHaveBeenCalled());
    removeSessionWebPluginRuntime('one');
    resolve({ ok: true });
    await pending;
    expect(mocks.installSessionWebPlugins).not.toHaveBeenCalled();
  });
  it('does not resurrect a session removed while workspace metadata is pending', async () => {
    let respond!: (response: Response) => void;
    mocks.fetch.mockReturnValueOnce(
      new Promise<Response>((resolve) => {
        respond = resolve;
      }),
    );
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    stops.push(stop);
    const pending = focusSessionWebPlugins('one', composition('a', 1), 'workspace-one');
    removeSessionWebPluginRuntime('one');
    respond(
      Response.json({
        host: composition('f', 1),
        workspaces: [{ id: 'workspace-one', webComposition: composition('e', 1) }],
      }),
    );
    await pending;
    expect(mocks.installSessionWebPlugins).not.toHaveBeenCalled();
  });
});

describe('same-origin composition source', () => {
  it('settles the host decision when a source omits it on bootstrap or reload', async () => {
    const read = async () => ({ host: composition('f', 1), workspaces: [] });
    const host = { onHubConnected: () => () => {} } as unknown as WebPluginRuntime;
    stops.push(startSessionWebPluginRuntime(host, { read, sameOrigin: true }));
    await refreshWebPluginCompositions();
    expect(webPluginMountState({ scope: 'host' }).phase).toBe('ready');
    expect(webPluginCompositionStore.state.template).toEqual({ mount: { scope: 'host' } });
    await reloadWebTemplateDecision();
    expect(webPluginCompositionStore.state.template).toEqual({ mount: { scope: 'host' } });
  });

  it('mounts from the page origin without the sealed hub or service worker, then restores the hub source', async () => {
    const read = vi.fn(async () => ({
      host: composition('f', 1),
      workspaces: [{ id: 'workspace-one', webComposition: composition('e', 1) }],
      template: { mount: { scope: 'host' as const } },
    }));
    const host = { onHubConnected: () => () => {} } as unknown as WebPluginRuntime;
    const stop = startSessionWebPluginRuntime(host, { read, sameOrigin: true });
    await refreshWebPluginCompositions();
    await focusSessionWebPlugins('one', composition('a', 1), 'workspace-one');
    expect(read).toHaveBeenCalled();
    expect(mocks.fetch).not.toHaveBeenCalled();
    expect(mocks.activateVerifiedPluginComposition).not.toHaveBeenCalled();
    expect(mocks.importSlotEntry).toHaveBeenCalledWith(`/verified-plugins/${'a'.repeat(64)}/1/slots/fixture.js`);
    expect(webPluginMountState({ scope: 'session', sessionId: 'one', workspaceId: 'workspace-one' }).phase).toBe(
      'ready',
    );
    stop();

    await start();
    await refreshWebPluginCompositions();
    expect(mocks.fetch).toHaveBeenCalled();
  });
});

it('admits local plugins and matching host inventories, with open-on-host for mismatches or missing verification', () => {
  const bundle = { packageName: 'calendar', pluginId: 'calendar', fingerprint: 'verified' };
  const host = { hostKey: 'remote', label: 'Remote', origin: 'https://remote.example' };
  expect(admittedHomeHosts([{ ...host, packages: [bundle] }], [bundle])).toEqual([
    { id: 'local', name: 'This host', admittedPluginIds: ['calendar'] },
    { id: 'remote', name: 'Remote', admittedPluginIds: ['calendar'], openOnHostUrl: host.origin },
  ]);
  for (const packages of [[], [{ ...bundle, fingerprint: 'mismatch' }], [{ ...bundle, pluginId: 'different' }]]) {
    expect(admittedHomeHosts([{ ...host, packages }], [bundle])[1]).toMatchObject({
      admittedPluginIds: [],
      openOnHostUrl: host.origin,
    });
  }
});

it("mounts another host's session from the hub's own copies and keeps its workspace through a refresh", async () => {
  await start();
  const remote = { workspace: composition('c', 1), session: composition('b', 1) };
  mocks.fetch.mockImplementation(async (url: string) =>
    url.startsWith('/api/compositions/remote')
      ? Response.json(remote)
      : Response.json({
          host: composition('f', 1),
          workspaces: [{ id: 'workspace-one', webComposition: composition('e', 1) }],
        }),
  );
  const compositions = await readRemoteWebCompositions(['workflows', 'approval', 'workflows']);
  expect(mocks.fetch).toHaveBeenCalledWith('/api/compositions/remote?plugins=approval%2Cworkflows', {
    cache: 'no-store',
  });
  expect(await readRemoteWebCompositions(['approval', 'workflows'])).toBe(compositions);
  const workspaceId = 'cloud/ws';
  await focusSessionWebPlugins('cloud/s', compositions.session, workspaceId, compositions.workspace);
  expect(mocks.installWorkspaceWebPlugins).toHaveBeenCalledWith(workspaceId, expect.anything());
  expect(webPluginMountState({ scope: 'session', sessionId: 'cloud/s', workspaceId }).phase).toBe('ready');
  await refreshWebPluginCompositions();
  expect(mocks.removeWorkspaceWebPlugins).not.toHaveBeenCalledWith(workspaceId);
  expect(webPluginMountState({ scope: 'workspace', workspaceId }).phase).toBe('ready');
  // A refresh may carry a new signed build, so the next focus asks the hub again.
  expect(await readRemoteWebCompositions(['approval', 'workflows'])).not.toBe(compositions);
});

describe('keyed per-slot refresh', () => {
  const fingerprinted = (id: string, revision: number, prints: Record<string, string>) => ({
    ...composition(id, revision, [], Object.keys(prints)),
    pluginFingerprints: prints,
  });
  const serve = (host: SessionWebComposition) =>
    mocks.fetch.mockImplementation(async () => Response.json({ host, workspaces: [] }));
  const handleOf = (id: string, revision: number) => openVerifiedAssetHandles().get(`${id.repeat(64)}:${revision}`);

  it('remounts only the slot whose fingerprint changed and refcounts each generation', async () => {
    slotPlugins = { a: { id: 'a', host: {} }, b: { id: 'b', host: {} }, c: { id: 'c', host: {} } };
    const stopA = vi.fn();
    const stopB = vi.fn();
    serve(fingerprinted('p', 1, { a: '1', b: '1' }));
    mocks.startPluginDefinitions.mockReturnValueOnce(stopA).mockReturnValueOnce(stopB);
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    stops.push(stop);
    await refreshWebPluginCompositions();
    expect(mocks.installHostWebPlugins).toHaveBeenCalledOnce();
    // Slots a and b plus the mount's styles.
    expect(handleOf('p', 1)).toBe(3);
    vi.clearAllMocks();
    mocks.startPluginDefinitions.mockReturnValue(vi.fn());

    serve(fingerprinted('q', 1, { a: '1', b: '2', c: '1' }));
    await refreshWebPluginCompositions();
    expect(mocks.importSlotEntry.mock.calls.map(([url]) => slotOf(url as string))).toEqual(['b', 'c']);
    expect(mocks.installHostWebPlugins.mock.calls).toEqual([[[slotPlugins.a, slotPlugins.b, slotPlugins.c]]]);
    expect(stopA).not.toHaveBeenCalled();
    expect(stopB).toHaveBeenCalledOnce();
    expect(mocks.replaceWebPluginSlot).not.toHaveBeenCalled();
    expect(mocks.startPluginDefinitions).toHaveBeenCalledTimes(2);
    // Slot a and the unchanged styles still hold generation p; b and c hold q.
    expect(handleOf('p', 1)).toBe(2);
    expect(handleOf('q', 1)).toBe(2);
    vi.clearAllMocks();

    serve(fingerprinted('r', 1, { b: '2', c: '1' }));
    await refreshWebPluginCompositions();
    expect(mocks.importSlotEntry).not.toHaveBeenCalled();
    expect(stopA).toHaveBeenCalledOnce();
    expect(mocks.replaceWebPluginSlot).toHaveBeenCalledWith({ scope: 'host' }, 'a', undefined);
    expect(handleOf('p', 1)).toBe(1);
    expect(handleOf('q', 1)).toBe(2);
    stop();
    expect(handleOf('p', 1)).toBeUndefined();
    expect(handleOf('q', 1)).toBeUndefined();
  });

  it('falls back to a whole remount when the host sends no fingerprints', async () => {
    slotPlugins = { a: { id: 'a', host: {} }, b: { id: 'b', host: {} } };
    serve(fingerprinted('s', 1, { a: '1', b: '1' }));
    await start();
    mocks.startPluginDefinitions.mockReturnValue(vi.fn());
    serve(composition('t', 1, [], ['a', 'b']));
    await refreshWebPluginCompositions();
    expect(mocks.importSlotEntry).toHaveBeenCalledTimes(2);
    expect(mocks.installHostWebPlugins).toHaveBeenCalledOnce();
    expect(mocks.replaceWebPluginSlot).not.toHaveBeenCalled();
    expect(handleOf('s', 1)).toBeUndefined();
  });
});

describe('mount counters', () => {
  /** The mount reports since the last call, without their wall-clock durations. */
  const reports = () =>
    telemetry.recorded
      .splice(0)
      .filter((event) => event.name === 'web.browser.plugin_mounts')
      .map((event) => event.attributes);
  /** Every registry call that rebuilds, as the registry itself saw them. */
  const registryCalls = () =>
    [
      mocks.installHostWebPlugins,
      mocks.installWorkspaceWebPlugins,
      mocks.installSessionWebPlugins,
      mocks.removeWorkspaceWebPlugins,
      mocks.bindSessionWebWorkspace,
      mocks.replaceWebPluginSlot,
    ].reduce((total, mock) => total + mock.mock.calls.length, 0);
  const counted = (trigger: string, loaded: number, reused: number, noop: number, rebuilds: number) => ({
    trigger,
    outcome: 'ready',
    slots_loaded: loaded,
    slots_reused: reused,
    slots_noop: noop,
    registry_rebuilds: rebuilds,
  });
  beforeEach(() => {
    telemetry.recorded = [];
  });

  it('reports no slot loads and no rebuilds for an unchanged refresh', async () => {
    await start();
    expect(reports()).toEqual([counted('refresh', 3, 0, 0, 3)]);

    await refreshWebPluginCompositions();
    expect(reports()).toEqual([counted('refresh', 0, 0, 3, 0)]);
    expect(mocks.importSlotEntry).not.toHaveBeenCalled();
    expect(registryCalls()).toBe(0);
  });

  it('separates loaded from reused slots when a composition changes, and counts a withdrawn slot', async () => {
    slotPlugins = { a: { id: 'a', host: {} }, b: { id: 'b', host: {} }, c: { id: 'c', host: {} } };
    const serve = (id: string, prints: Record<string, string>) =>
      mocks.fetch.mockImplementation(async () =>
        Response.json({
          host: { ...composition(id, 1, [], Object.keys(prints)), pluginFingerprints: prints },
          workspaces: [],
        }),
      );
    serve('p', { a: '1', b: '1' });
    await start();
    expect(reports()).toEqual([counted('refresh', 2, 0, 0, 1)]);
    mocks.startPluginDefinitions.mockReturnValue(vi.fn());

    serve('q', { a: '1', b: '2', c: '1' });
    await refreshWebPluginCompositions();
    expect(reports()).toEqual([counted('refresh', 2, 1, 0, 1)]);
    expect(registryCalls()).toBe(1);
    vi.clearAllMocks();

    serve('r', { b: '2', c: '1' });
    await refreshWebPluginCompositions();
    expect(reports()).toEqual([counted('refresh', 0, 2, 0, 2)]);
    expect(registryCalls()).toBe(2);
  });

  it('reports a session mount once and stays silent for an unchanged focus', async () => {
    await start();
    reports();
    await focusSessionWebPlugins('one', composition('a', 1), 'workspace-one');
    expect(reports()).toEqual([counted('session', 1, 0, 0, 1)]);
    expect(registryCalls()).toBe(1);
    await focusSessionWebPlugins('one', composition('a', 1), 'workspace-one');
    expect(reports()).toEqual([]);
  });

  it('withdraws the plugins of a newly sandboxed workspace once and leaves it alone on later refreshes', async () => {
    const running = vi.fn();
    mocks.startPluginDefinitions.mockReturnValue(running);
    const stop = startSessionWebPluginRuntime({ onHubConnected: () => () => {} } as unknown as WebPluginRuntime);
    stops.push(stop);
    await refreshWebPluginCompositions();
    vi.clearAllMocks();
    reports();
    const sandboxed = () =>
      Response.json({
        host: composition('f', 1),
        workspaces: [
          { id: 'workspace-one', webComposition: null },
          { id: 'workspace-two', webComposition: composition('d', 1) },
        ],
      });
    mocks.fetch.mockImplementation(async () => sandboxed());
    await refreshWebPluginCompositions();
    expect(running).toHaveBeenCalledOnce();
    expect(mocks.installWorkspaceWebPlugins.mock.calls).toEqual([['workspace-one', []]]);
    expect(reports()).toEqual([counted('refresh', 0, 0, 2, 1)]);

    vi.clearAllMocks();
    await refreshWebPluginCompositions();
    expect(reports()).toEqual([counted('refresh', 0, 0, 2, 0)]);
    expect(registryCalls()).toBe(0);
    expect(webPluginMountState({ scope: 'workspace', workspaceId: 'workspace-one' })).toEqual({ phase: 'ready' });

    // The sandbox is gone again, so the host's own plugins return.
    mocks.fetch.mockImplementation(async () =>
      Response.json({
        host: composition('f', 1),
        workspaces: [{ id: 'workspace-one', webComposition: composition('e', 1) }],
      }),
    );
    await refreshWebPluginCompositions();
    expect(mocks.installWorkspaceWebPlugins).toHaveBeenCalledWith('workspace-one', [slotPlugins.fixture]);
  });

  it('marks failed refreshes and superseded focuses so their counts are not read as unchanged mounts', async () => {
    await start();
    reports();
    automaticScriptLoad = false;
    const focus = focusSessionWebPlugins('one', composition('a', 1), 'workspace-one');
    await vi.waitFor(() => expect(pendingImports).toHaveLength(1));
    removeSessionWebPluginRuntime('one');
    pendingImports[0]!.release();
    await focus;
    expect(reports()).toEqual([{ ...counted('session', 1, 0, 0, 0), outcome: 'superseded' }]);

    mocks.fetch.mockResolvedValueOnce(new Response(null, { status: 503 }));
    await expect(refreshWebPluginCompositions()).rejects.toThrow('503');
    expect(reports()).toEqual([{ ...counted('refresh', 0, 0, 0, 0), outcome: 'error' }]);
  });
});

describe('mount priority', () => {
  const runtimeStub = { onHubConnected: () => () => {} } as unknown as WebPluginRuntime;
  /** Holds back one composition's verification until the returned function runs. */
  function stall(id: string, revision = 1): () => void {
    const releases: Array<() => void> = [];
    mocks.activateVerifiedPluginComposition.mockImplementation(async (entry: SessionWebComposition) => {
      if (entry.id === id.repeat(64) && entry.revision === revision)
        await new Promise<void>((resolve) => releases.push(resolve));
      return { ok: true, revision: entry.revision };
    });
    return () => {
      for (const release of releases.splice(0)) release();
    };
  }
  const installs = () => mocks.installWorkspaceWebPlugins.mock.calls.map(([id]) => id as string);

  it('opens the focused session while an unrelated workspace is stalled, host and focused workspace first', async () => {
    const release = stall('e');
    stops.push(startSessionWebPluginRuntime(runtimeStub));
    const done = refreshWebPluginCompositions();
    await focusSessionWebPlugins('two', composition('b', 1), 'workspace-two');

    expect(webPluginMountState({ scope: 'session', workspaceId: 'workspace-two', sessionId: 'two' })).toEqual({
      phase: 'ready',
    });
    expect(installs()).toEqual(['workspace-two']);
    expect(mocks.installHostWebPlugins.mock.invocationCallOrder[0]).toBeLessThan(
      mocks.installWorkspaceWebPlugins.mock.invocationCallOrder[0]!,
    );
    expect(webPluginMountState({ scope: 'workspace', workspaceId: 'workspace-one' }).phase).toBe('loading');
    // Another session of the ready workspace and an explicit retry do not wait for the stalled one either.
    await focusSessionWebPlugins('three', composition('c', 1), 'workspace-two');
    await retryWebPluginCompositions();
    expect(installs()).toEqual(['workspace-two']);

    release();
    await done;
    expect(installs()).toEqual(['workspace-two', 'workspace-one']);
    expect(webPluginCompositionStore.state.phase).toBe('ready');
  });

  it('mounts a workspace focused during a stall ahead of its turn', async () => {
    const release = stall('e');
    stops.push(startSessionWebPluginRuntime(runtimeStub));
    const done = refreshWebPluginCompositions();
    await vi.waitFor(() =>
      expect(mocks.activateVerifiedPluginComposition).toHaveBeenCalledWith(
        expect.objectContaining({ id: composition('e', 1).id }),
      ),
    );
    expect(installs()).toEqual([]);
    await focusSessionWebPlugins('two', composition('b', 1), 'workspace-two');
    expect(installs()).toEqual(['workspace-two']);
    release();
    await done;
    expect(installs()).toEqual(['workspace-two', 'workspace-one']);
  });

  it('mounts the workspace that owns the app before unrelated ones', async () => {
    const release = stall('e');
    mocks.fetch.mockImplementation(async () =>
      Response.json({
        host: composition('f', 1),
        template: { mount: { scope: 'workspace', workspaceId: 'workspace-two' } },
        workspaces: [
          { id: 'workspace-one', webComposition: composition('e', 1) },
          { id: 'workspace-two', webComposition: composition('d', 1) },
        ],
      }),
    );
    stops.push(startSessionWebPluginRuntime(runtimeStub));
    const done = refreshWebPluginCompositions();
    await vi.waitFor(() => expect(installs()).toEqual(['workspace-two']));
    release();
    await done;
  });

  it('applies a withdrawal announced while a workspace is stalled and never installs what it withdrew', async () => {
    slotPlugins = {
      fixture: { id: 'fixture' },
      kept: { id: 'kept', workspace: {} },
      revoked: { id: 'revoked', workspace: {} },
    };
    const serve = (revision: number, plugins: string[], two: string[]) =>
      mocks.fetch.mockImplementation(async () =>
        Response.json({
          host: composition('f', 1),
          workspaces: [
            { id: 'workspace-one', webComposition: composition('e', revision, [], plugins) },
            { id: 'workspace-two', webComposition: composition('d', revision, [], two) },
          ],
        }),
      );
    serve(1, ['kept', 'revoked'], ['kept', 'revoked']);
    const release = stall('e');
    telemetry.recorded = [];
    stops.push(startSessionWebPluginRuntime(runtimeStub));
    const first = refreshWebPluginCompositions();
    await focusSessionWebPlugins('two', composition('b', 1), 'workspace-two');

    serve(2, ['kept'], ['kept']);
    const second = refreshWebPluginCompositions();
    expect(second).not.toBe(first);
    // The mounted workspace loses the plugin at once, though the stalled one still holds up the rest.
    await vi.waitFor(() =>
      expect(mocks.replaceWebPluginSlot).toHaveBeenCalledWith(
        { scope: 'workspace', workspaceId: 'workspace-two' },
        'revoked',
        undefined,
      ),
    );
    release();
    await Promise.all([first, second]);
    const one = mocks.installWorkspaceWebPlugins.mock.calls.filter(([id]) => id === 'workspace-one');
    expect(one).toEqual([['workspace-one', [slotPlugins.kept]]]);
    expect(
      telemetry.recorded
        .filter(({ name, attributes }) => name === 'web.browser.plugin_mounts' && attributes?.trigger === 'refresh')
        .map(({ attributes }) => attributes?.outcome),
    ).toEqual(['superseded', 'ready']);
  });
});

it('withdraws removed slots before staging and never restores them when startup fails', async () => {
  slotPlugins = { a: { id: 'a', host: {} }, b: { id: 'b', host: {} }, c: { id: 'c', host: {} } };
  let host = composition('p', 1, [], ['a', 'b']);
  mocks.fetch.mockImplementation(async () => Response.json({ host, workspaces: [] }));
  const old = vi.fn();
  const revoked = vi.fn();
  const staged = vi.fn();
  mocks.startPluginDefinitions.mockReturnValueOnce(old).mockReturnValueOnce(revoked);
  await start();
  host = composition('q', 2, [], ['a', 'c']);
  mocks.startPluginDefinitions.mockReturnValueOnce(staged).mockImplementationOnce(() => {
    throw new Error('failed startup');
  });
  await expect(refreshWebPluginCompositions()).rejects.toThrow('failed startup');
  expect(revoked).toHaveBeenCalledOnce();
  expect(staged).toHaveBeenCalledOnce();
  expect(old).not.toHaveBeenCalled();
  expect(mocks.installHostWebPlugins).not.toHaveBeenCalled();
  expect(mocks.replaceWebPluginSlot.mock.calls).toEqual([[{ scope: 'host' }, 'b', undefined]]);
});

it('revokes qualified mounts on inventory loss and refuses stale focus', async () => {
  await start();
  const hostId = '11111111-1111-4111-8111-111111111111';
  const host = {
    hostKey: 'studio',
    hostId,
    origin: 'https://studio.example',
    label: 'Studio',
    packages: [{ packageName: 'fixture', pluginId: 'fixture', fingerprint: '1' }],
  };
  beginHostInventoryRequest()([host]);
  const sessionId = hostId + '/s';
  const workspaceId = hostId + '/w';
  const focus = () => focusSessionWebPlugins(sessionId, composition('e', 2), workspaceId, composition('f', 2));
  await focus();
  beginHostInventoryRequest()();
  expect(mocks.removeHostWebPlugins).not.toHaveBeenCalled();
  beginHostInventoryRequest()([]);
  expect(mocks.removeSessionWebPlugins).toHaveBeenCalledWith(sessionId);
  expect(mocks.removeWorkspaceWebPlugins).toHaveBeenCalledWith(workspaceId);
  expect(mocks.removeHostWebPlugins).toHaveBeenCalledWith(hostId);
  await expect(focus()).rejects.toThrow('no longer admitted');
});

it('deletes retired mount-state keys when evicting unheld session mounts', async () => {
  await start();
  await focusSessionWebPlugins('s1', composition('a', 1), 'workspace-one');
  await focusSessionWebPlugins('s2', composition('b', 1), 'workspace-one');
  expect(webPluginCompositionStore.state.mounts['session:s1']).toEqual({ phase: 'ready' });
  expect(webPluginCompositionStore.state.mounts['session:s2']).toEqual({ phase: 'ready' });
  const evicted = evictUnheldSessionWebPlugins(new Set(), 0);
  expect(evicted).toEqual(['s1']);
  expect(webPluginCompositionStore.state.mounts['session:s1']).toBeUndefined();
  expect(webPluginCompositionStore.state.mounts['session:s2']).toEqual({ phase: 'ready' });
});

it('cancels a stalled stylesheet when a replacement mount arrives', async () => {
  await start();
  automaticStyleLoad = false;
  const firstDescriptor = composition('a', 1, ['/stalled.css']);
  const secondDescriptor = composition('b', 1, ['/fresh.css']);
  const first = focusSessionWebPlugins('one', firstDescriptor, 'workspace-one');
  const stalledLink = () => appended.find((el) => el.href.endsWith('/stalled.css'));
  await vi.waitFor(() => expect(stalledLink()).toBeDefined());

  automaticStyleLoad = true;
  const second = focusSessionWebPlugins('one', secondDescriptor, 'workspace-one');
  await Promise.all([first, second]);
  expect(stalledLink()!.removed).toBe(true);
  expect(webPluginCompositionStore.state.mounts['session:one']).toEqual({ phase: 'ready' });
});

it('times out a stalled stylesheet, removes its link element, and admits a later retry', async () => {
  vi.useFakeTimers();
  try {
    await start();
    automaticStyleLoad = false;
    const stalledDescriptor = composition('a', 1, ['/timeout.css']);
    const pending = focusSessionWebPlugins('one', stalledDescriptor, 'workspace-one');
    const rejection = expect(pending).rejects.toThrow('Timed out loading verified plugin styles');
    const stalledLink = () => appended.find((el) => el.href.endsWith('/timeout.css'));
    await vi.waitFor(() => expect(stalledLink()).toBeDefined());

    await vi.advanceTimersByTimeAsync(STYLE_LOAD_TIMEOUT_MS + 1);
    await rejection;
    expect(stalledLink()!.removed).toBe(true);
    expect(webPluginCompositionStore.state.mounts['session:one']).toMatchObject({ phase: 'error' });

    automaticStyleLoad = true;
    await focusSessionWebPlugins('one', composition('b', 1, ['/retry.css']), 'workspace-one');
    expect(webPluginCompositionStore.state.mounts['session:one']).toEqual({ phase: 'ready' });
  } finally {
    vi.useRealTimers();
  }
});

it('fences a stale in-flight mount removed during stylesheet load so late load cannot revive it', async () => {
  await start();
  automaticStyleLoad = false;
  const descriptor = composition('a', 1, ['/late-load.css']);
  const pending = focusSessionWebPlugins('stale', descriptor, 'workspace-one');
  const link = () => appended.find((el) => el.href.endsWith('/late-load.css'));
  await vi.waitFor(() => expect(link()).toBeDefined());

  removeSessionWebPluginRuntime('stale');
  link()!.dispatch('load');
  await pending;

  expect(link()!.removed).toBe(true);
  expect(webPluginCompositionStore.state.mounts['session:stale']).toBeUndefined();
});

it('keeps mount state bounded across 10,000 frontend session transitions with eviction', async () => {
  await start();
  const baseDescriptor = composition('a', 1, []);
  const TOTAL_TRANSITIONS = 10_000;
  for (let i = 0; i < TOTAL_TRANSITIONS; i += 1) {
    const sessionId = `s-${i}`;
    await focusSessionWebPlugins(sessionId, baseDescriptor, 'workspace-one');
    evictUnheldSessionWebPlugins(new Set([sessionId]), 0);
  }
  const sessionMounts = Object.keys(webPluginCompositionStore.state.mounts).filter((key) => key.startsWith('session:'));
  expect(sessionMounts.length).toBeLessThanOrEqual(1);
  expect(sessionMounts).toEqual([`session:s-${TOTAL_TRANSITIONS - 1}`]);
  expect(webPluginCompositionStore.state.mounts[`session:s-0`]).toBeUndefined();

  removeSessionWebPluginRuntime(`s-${TOTAL_TRANSITIONS - 1}`);
  const remaining = Object.keys(webPluginCompositionStore.state.mounts).filter((key) => key.startsWith('session:'));
  expect(remaining).toEqual([]);
});

vi.mock('../../src/types/logger', () => ({ defaultWebLogger: { warn: vi.fn(), error: vi.fn() } }));
