import { createTextLink, isPoProtocolError } from '@agimon-ai/po-contract';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { poProtocol, createPoProtocolClient as createProtocolClient } from '@agimon-ai/po-transport';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { PoHubAccessContract, PoHubContract } from '../../../../../src/schemas/protocolHubContract';
import { PoSessionConsultContract } from '../../../../../src/schemas/protocolSessionConsultContract';
import { PoSessionContract } from '../../../../../src/schemas/protocolSessionContract';
import { PoSessionCollaborationDeliveryContract } from '../../../../../src/schemas/protocolSessionDeliveryContract';
import { createHeadlessHub, type HeadlessHub } from '../../../../../src/server/headlessHub';
import { createHeadlessProtocol } from '../../../../../src/server/headlessProtocol';
import type { HeadlessSessionHost } from '../../../../../src/systems/main/types/headlessSessionHost';
import type { DirectHarnessFrame, DirectHarnessRuntime } from '../../../../../src/types/server/directHarnessRuntime';

const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

function hub(): HeadlessHub {
  const created = createHeadlessHub({
    platform: createNodePlatform(),
    manager: { closeSession: vi.fn(async () => undefined) } as never,
    readGitStatus: async () => undefined,
  });
  cleanups.push(() => created.close());
  return created;
}

/** Two text links back to back; `drop` ends both without a goodbye, like a crashed socket. */
function linkPair() {
  const client = createTextLink({
    send: (text) => queueMicrotask(() => server.deliver(text)),
    close: () => server.ended('closed'),
  });
  const server = createTextLink({
    send: (text) => queueMicrotask(() => client.deliver(text)),
    close: () => client.ended('closed'),
  });
  return {
    client: client.link,
    server: server.link,
    drop: () => {
      server.ended('crashed');
      client.ended('crashed');
    },
  };
}

/** The container's session: a fake runtime the stock `po.session` projection serves. */
function containerSession(sessionId: string) {
  let exit!: (code: number) => void;
  const exited = new Promise<number>((resolve) => {
    exit = resolve;
  });
  const direct = {
    sessionId,
    laneName: 'main',
    exited,
    onPresentationFrame: () => () => undefined,
    readEntries: vi.fn(async () => ({ entries: [], leafId: null })),
    readState: vi.fn(async () => ({ sessionId, thinkingLevel: 'off', isStreaming: false, fastMode: false })),
    readLifecycle: vi.fn(async () => ({ operation: null, paused: false, revision: 0, queue: [] })),
    listCommands: vi.fn(() => []),
    availableModels: vi.fn(async () => [{ provider: 'test', id: 'm', api: 'test' }]),
    availableThinkingLevels: vi.fn(async () => ['off']),
    setFastMode: vi.fn(async () => undefined),
    setName: vi.fn(async () => undefined),
    submitPrompt: vi.fn(async () => ({ settled: Promise.resolve() })),
    abort: vi.fn(async () => undefined),
    getSessionStats: vi.fn(async () => ({})),
    session: { snapshot: async () => ({}) },
  } as unknown as DirectHarnessRuntime & Record<string, ReturnType<typeof vi.fn>>;
  const host: HeadlessSessionHost = {
    runtime: direct,
    host: undefined,
    toolSurface: {} as HeadlessSessionHost['toolSurface'],
    mcpSurface: {} as HeadlessSessionHost['mcpSurface'],
    preparePackages: async () => {},
    activatePackages: async () => undefined,
    canDispatch: () => true,
    onPresentationFrame: (_listener: (frame: DirectHarnessFrame) => void) => () => undefined,
    respondToExtensionUi: () => false,
    dispose: async () => undefined,
  };
  return { host, direct, exit };
}

/** The container hub with one session, a host hub with its mirror, and a browser on the host. */
async function scenario(settingsSwitch?: DirectHarnessRuntime['settingsSwitch'], internal = true) {
  const container = hub();
  container.registerWorkspace({ id: 'w1', root: '/w1' });
  const inner = containerSession('s1');
  if (settingsSwitch) Object.assign(inner.direct, { settingsSwitch });
  container.register({ id: 's1', workspaceId: 'w1', name: 'Boxed', cwd: '/w1', createdAt: 'now', host: inner.host });
  const containerProtocol = createHeadlessProtocol({ protocol: poProtocol, hub: container });
  cleanups.push(() => containerProtocol.close());
  let permitted = true;
  let pair = linkPair();
  const link = createProtocolClient({
    name: 'host',
    openLink: async () => {
      pair = linkPair();
      containerProtocol.accept(pair.server, { current: () => permitted });
      return pair.client;
    },
  });
  await link.connect();
  cleanups.push(() => link.dispose());
  const held = await link.get(PoSessionContract, { sessionId: 's1' });
  let exitMirror!: () => void;
  const mirrorExited = new Promise<number>((resolve) => {
    exitMirror = () => resolve(0);
  });
  const host = hub();
  host.registerWorkspace({ id: 'w1', root: '/w1', sandbox: 'container' });
  const mirror: HeadlessSessionHost = {
    runtime: { exited: mirrorExited, session: { snapshot: async () => ({}) } } as unknown as DirectHarnessRuntime,
    agentSession: {
      session: held,
      connected: () => link.connected,
    },
    host: undefined,
    toolSurface: {} as HeadlessSessionHost['toolSurface'],
    mcpSurface: {} as HeadlessSessionHost['mcpSurface'],
    preparePackages: async () => {},
    activatePackages: async () => undefined,
    canDispatch: () => true,
    onPresentationFrame: () => () => undefined,
    respondToExtensionUi: () => false,
    dispose: async () => undefined,
  };
  host.register({ id: 's1', workspaceId: 'w1', name: 'Boxed', cwd: '/w1', createdAt: 'now', host: mirror });
  const hostProtocol = createHeadlessProtocol({ protocol: poProtocol, hub: host });
  cleanups.push(() => hostProtocol.close());
  const browserLink = linkPair();
  hostProtocol.accept(browserLink.server, internal ? { internalContainerBridge: true } : {});
  const browser = createProtocolClient({ name: 'browser', openLink: async () => browserLink.client });
  await browser.connect();
  cleanups.push(() => browser.dispose());
  const session = await browser.get(PoSessionContract, { sessionId: 's1' });
  const revokeSource = () => {
    permitted = false;
    containerProtocol.reauthorize();
  };
  return { container, inner, link, held, host, session, browser, exitMirror, revokeSource, drop: () => pair.drop() };
}

describe('a mirror session forwards po.session to the host that runs it', () => {
  it('does not infer a trusted bridge from absent human attribution', async () => {
    const t = await scenario(undefined, false);
    expect(await t.session.getAvailableModels()).toEqual([{ provider: 'test', id: 'm' }]);
    const access = await t.browser.get(PoHubAccessContract, {});
    expect(access.interact.value.s1).toBe(false);
    const hubRef = await t.browser.get(PoHubContract, {});
    await expect(
      hubRef.invoke({
        mount: { scope: 'session', sessionId: 's1' },
        service: 'approval',
        method: 'decide',
        input: {},
      }),
    ).rejects.toMatchObject({ code: 'forbidden' });
    await expect(t.session.setName('external')).rejects.toThrow('unsupported_on_mirrored_route');
    expect(t.inner.direct.setName).not.toHaveBeenCalled();
    const redirect = /unsupported_on_mirrored_route: connect to the authoritative host for collaboration and receipts/u;
    await expect(t.browser.get(PoSessionCollaborationDeliveryContract, { sessionId: 's1' })).rejects.toThrow(redirect);
    await expect(t.browser.get(PoSessionConsultContract, { sessionId: 's1' })).rejects.toThrow(redirect);
  });

  it('clears the mirror projection on source revocation', async () => {
    const t = await scenario(undefined, false);
    expect(t.session.state.value).not.toBeNull();
    t.revokeSource();
    await vi.waitFor(() => expect(t.session.state.value).toBeNull());
    await expect(t.session.getAvailableModels()).rejects.toThrow();
  });

  it('restores the current switch projection over a reconnect and accepts only the matching retry', async () => {
    const failed = {
      id: 'retry-1',
      phase: 'failed' as const,
      from: { mode: [] },
      to: { mode: ['Plan'] },
      retryable: true,
    };
    const retry = vi.fn();
    let current: typeof failed | undefined;
    let publish: ((status: typeof failed) => void) | undefined;
    const t = await scenario({
      current: () => current,
      subscribe(listener) {
        publish = listener;
        return () => {
          publish = undefined;
        };
      },
      request: vi.fn(),
      retry,
      isApplying: () => false,
      cancel: vi.fn(),
    });
    t.drop();
    await vi.waitFor(() => expect(t.link.connected).toBe(false));
    current = failed;
    publish?.(failed);
    await t.link.connect();
    await vi.waitFor(() =>
      expect(t.session.state.value?.presentation?.projections).toContainEqual(
        expect.objectContaining({ frame: { type: 'settings_switch', settingsSwitch: failed } }),
      ),
    );
    await expect(t.session.extensionUiResponse({ id: 'settings-switch:stale', confirmed: true })).rejects.toThrow();
    expect(retry).not.toHaveBeenCalled();
    await t.session.extensionUiResponse({ id: 'settings-switch:retry-1', confirmed: true });
    expect(retry).toHaveBeenCalledExactlyOnceWith('retry-1');
    expect(t.inner.direct.submitPrompt).not.toHaveBeenCalled();
  });

  it('republishes the container state and runs every method there', async () => {
    const t = await scenario();
    await vi.waitFor(() => expect(t.session.state.value).toEqual(t.held.state.value));
    expect(t.session.alive.value).toBe(true);

    await t.session.setFastMode(true);
    expect(t.inner.direct.setFastMode).toHaveBeenCalledWith(true);
    await vi.waitFor(() => expect(t.session.state.value?.snapshot.fastMode).toBe(true));
    await t.session.setName('renamed');
    expect(t.inner.direct.setName).toHaveBeenCalledWith('renamed');
    vi.mocked(t.inner.direct.readLifecycle).mockResolvedValue({
      operation: { id: 'container-run', kind: 'run', status: 'open' },
      paused: false,
      revision: 1,
      queue: [],
    });
    await t.session.abort();
    expect(t.inner.direct.abort).toHaveBeenCalledWith('container-run');
    expect(await t.session.getAvailableModels()).toEqual([{ provider: 'test', id: 'm' }]);
  });

  it('fails at once while the link is down instead of waiting for the reconnect', async () => {
    const t = await scenario();
    t.drop();
    await vi.waitFor(() => expect(t.link.connected).toBe(false));
    const started = Date.now();
    const error = await t.session.setName('while down').catch((failure: unknown) => failure);
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(isPoProtocolError(error, 'unavailable')).toBe(true);
    expect(String((error as Error).message)).toContain('not reachable');
    expect(t.inner.direct.setName).not.toHaveBeenCalled();

    // Back once the link is: the held reference re-establishes and calls go through again.
    await t.link.connect();
    await vi.waitFor(() => expect(t.held.status).toBe('live'));
    await t.session.setName('after');
    expect(t.inner.direct.setName).toHaveBeenCalledWith('after');
  });

  it('turns alive false, and the host drops the mirror, when the mirror exits', async () => {
    const t = await scenario();
    t.exitMirror();
    await vi.waitFor(() => expect(t.session.alive.value).toBe(false));
    await vi.waitFor(() => expect(t.host.session('s1')).toBeUndefined());
  });

  it('carries the container alive flag when the container runtime exits', async () => {
    const t = await scenario();
    t.inner.exit(0);
    await vi.waitFor(() => expect(t.held.alive.value).toBe(false));
    await vi.waitFor(() => expect(t.session.alive.value).toBe(false));
  });

  it('refuses with an accurate message once the mirror was replaced', async () => {
    const t = await scenario();
    await t.host.closeSession('s1');
    const error = await t.session.setName('late').catch((failure: unknown) => failure);
    expect(String((error as Error).message)).not.toContain('Desktop');
    expect(t.inner.direct.setName).not.toHaveBeenCalled();
  });

  it('never runs git for a session of a sandboxed workspace', async () => {
    const readGitStatus = vi.fn(async () => ({ branch: 'main', dirty: false }));
    const host = createHeadlessHub({
      platform: createNodePlatform(),
      manager: { closeSession: vi.fn(async () => undefined) } as never,
      readGitStatus,
    });
    cleanups.push(() => host.close());
    host.registerWorkspace({ id: 'boxed', root: '/boxed', sandbox: 'container' });
    host.registerWorkspace({ id: 'local', root: '/local' });
    host.register({
      id: 'a',
      workspaceId: 'boxed',
      name: 'a',
      cwd: '/boxed',
      createdAt: 'now',
      host: containerSession('a').host,
    });
    host.register({
      id: 'b',
      workspaceId: 'local',
      name: 'b',
      cwd: '/local',
      createdAt: 'now',
      host: containerSession('b').host,
    });
    await vi.waitFor(() => expect(readGitStatus).toHaveBeenCalledWith('/local', expect.anything()));
    expect(readGitStatus).toHaveBeenCalledTimes(1);
  });
});
