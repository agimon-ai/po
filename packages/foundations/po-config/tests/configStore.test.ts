import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, describe, expect, it } from 'vitest';

import { PoConfigConflictError } from '../src/dataTypes/configErrors';
import {
  PO_HOST_CONFIG_STORE_CONTRACT,
  PO_SESSION_CONFIG_STORE_CONTRACT,
  PO_WORKSPACE_CONFIG_STORE_CONTRACT,
} from '../src/schemas/configContract';
import { globalSettingsCachePath } from '../src/services/config/core';
import { acquireConfigStore, createConfigStore, createConfigStoreProxy } from '../src/services/configStore';
import type { ConfigChange, HierarchicalConfigService } from '../src/services/configStore/type';
import {
  createNativePoConfigContext,
  createPoConfigService,
  refreshPoConfigSettings,
} from '../src/services/sessionConfig';
import {
  PO_SESSION_CONFIG_ENTRY_TYPE,
  readSessionConfigOverrides,
  type SessionConfigJournal,
} from '../src/services/sessionConfigLayer';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

function memoryJournal(): SessionConfigJournal & { entries: { type: string; data: unknown }[] } {
  const entries: { type: string; data: unknown }[] = [];
  return {
    entries,
    async customSnapshot(customType, validator) {
      const entry = entries.findLast(
        (candidate) => candidate.type === customType && (validator?.accepts(candidate.data) ?? true),
      );
      return { available: true, ...(entry ? { entry: { data: entry.data } } : {}) };
    },
    async appendCustomEntry(type, data) {
      entries.push({ type, data: structuredClone(data) });
    },
  };
}

function fixture(options: { member?: boolean } = {}) {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-config-store-')));
  roots.push(root);
  const home = path.join(root, 'home');
  const repo = path.join(root, 'repo');
  fs.mkdirSync(path.join(home, '.po'), { recursive: true });
  fs.mkdirSync(path.join(repo, '.po'), { recursive: true });
  const hostFile = path.join(home, '.po', 'config.yaml');
  const repoFile = path.join(repo, '.po', 'config.yaml');
  const member = { issuer: 'https://issuer.test', subject: 'me', org: 'org' };
  if (options.member !== false) {
    fs.mkdirSync(path.join(home, '.po', 'web'), { recursive: true });
    fs.writeFileSync(
      path.join(home, '.po', 'web', 'hub-trust.json'),
      JSON.stringify({
        owner: { issuer: member.issuer, subject: member.subject },
        ownerNetworkId: member.org,
        issuers: [{ issuer: member.issuer }],
      }),
    );
  }
  const setGlobal = (yaml: string) =>
    fs.writeFileSync(globalSettingsCachePath(home, {}, path), JSON.stringify({ binding: member, yaml }));
  const env = createNodePlatform().env(root);
  const journal = memoryJournal();
  const common = { path, fs: env, context, homeDirectory: home, environment: {} };
  return {
    home,
    repo,
    hostFile,
    repoFile,
    setGlobal,
    journal,
    env,
    host: (extra = {}) => createConfigStore({ ...common, level: 'host', ...extra }),
    workspace: (extra = {}) => createConfigStore({ ...common, level: 'workspace', workspaceRoot: repo, ...extra }),
    session: (extra = {}) => createConfigStore({ ...common, level: 'session', workspaceRoot: repo, journal, ...extra }),
  };
}

describe('hierarchical config store', () => {
  it('resolves models.defaultTier session > workspace > host > global > default with origins', async () => {
    const f = fixture();
    const session = f.session();
    expect(await session.get(['models', 'defaultTier'])).toEqual({ value: undefined, origin: 'default', byLayer: {} });
    f.setGlobal('models:\n  defaultTier: fast\n');
    expect(await session.get(['models', 'defaultTier'])).toMatchObject({ value: 'fast', origin: 'global' });
    fs.writeFileSync(f.hostFile, 'models:\n  defaultTier: standard\n');
    expect(await session.get(['models', 'defaultTier'])).toMatchObject({ value: 'standard', origin: 'host' });
    fs.writeFileSync(f.repoFile, 'models:\n  defaultTier: strong\n');
    expect(await session.get(['models', 'defaultTier'])).toMatchObject({ value: 'strong', origin: 'workspace' });
    expect(await session.set('session', ['models', 'defaultTier'], 'fast')).toMatchObject({ applied: true });
    expect(await session.get(['models', 'defaultTier'])).toEqual({
      value: 'fast',
      origin: 'session',
      byLayer: { global: 'fast', host: 'standard', workspace: 'strong', session: 'fast' },
    });
    // Each scope sees only its own layers.
    expect((await f.workspace().get(['models', 'defaultTier'])).value).toBe('strong');
    expect((await f.host().get(['models', 'defaultTier'])).value).toBe('standard');
    expect(f.host().layers).toEqual(['global', 'host']);
    expect(session.layers).toEqual(['global', 'host', 'workspace', 'session']);
  });

  it('ignores a global value for a non-portable key and reports the host origin', async () => {
    const f = fixture();
    f.setGlobal('models:\n  tiers:\n    fast:\n      models: [g/fast]\n');
    fs.writeFileSync(f.hostFile, 'models:\n  tiers:\n    fast:\n      models: [h/fast]\n');
    const resolution = await f.session().get(['models', 'tiers', 'fast', 'models']);
    expect(resolution).toEqual({ value: ['h/fast'], origin: 'host', byLayer: { host: ['h/fast'] } });
  });

  it('writes host and workspace files atomically with strict validation and expectedHash', async () => {
    const f = fixture();
    fs.writeFileSync(f.hostFile, '# keep me\nprojectTrust: ask\n');
    const host = f.host();
    const [, hostLayer] = await host.inspect();
    expect(hostLayer).toMatchObject({ layer: 'host', path: f.hostFile, exists: true, writable: true });
    const result = await host.edit({
      layer: 'host',
      expectedHash: hostLayer!.hash,
      edits: [
        { keyPath: ['wake', 'planner', 'model'], value: 'fast' },
        { keyPath: ['models', 'defaultTier'], value: 'standard' },
      ],
    });
    expect(result).toMatchObject({ applied: true, layer: 'host' });
    expect(fs.readFileSync(f.hostFile, 'utf8')).toContain('# keep me');
    expect((await host.effective()).wake).toEqual({ planner: { model: 'fast' } });
    await expect(
      host.set('host', ['models', 'defaultTier'], 'fast', { expectedHash: hostLayer!.hash }),
    ).rejects.toBeInstanceOf(PoConfigConflictError);
    const workspace = f.workspace();
    expect(await workspace.set('workspace', ['canvas', 'directory'], 'boards')).toMatchObject({ applied: true });
    expect(fs.readFileSync(f.repoFile, 'utf8')).toContain('boards');
  });

  it('refuses invalid, out-of-scope and untrusted writes without touching a byte', async () => {
    const f = fixture();
    fs.writeFileSync(f.hostFile, 'projectTrust: ask\n');
    fs.writeFileSync(f.repoFile, 'projectTrust: always\n');
    const before = [fs.readFileSync(f.hostFile, 'utf8'), fs.readFileSync(f.repoFile, 'utf8')];
    const host = f.host();
    const workspace = f.workspace();
    const session = f.session();
    expect(await host.set('host', ['models', 'defaultTier'], 'huge')).toMatchObject({
      applied: false,
      reason: 'invalid-value',
    });
    expect(await host.set('host', ['wake', 'planner', 'model'], 'sonnet')).toMatchObject({ reason: 'invalid-value' });
    expect(await workspace.set('workspace', ['providers', 'packages'], ['x'])).toMatchObject({ reason: 'layer-scope' });
    expect(await workspace.set('workspace', ['review', 'features', 'code', 'models'], ['fast'])).toMatchObject({
      reason: 'review-trust',
    });
    expect(await session.set('host', ['models', 'defaultTier'], 'fast')).toMatchObject({ reason: 'mount-scope' });
    expect(await session.set('session', ['models', 'tiers'], 'x')).toMatchObject({ reason: 'session-allowlist' });
    expect(await session.set('session', ['models', 'defaultTier'], 'huge')).toMatchObject({ reason: 'invalid-value' });
    expect([fs.readFileSync(f.hostFile, 'utf8'), fs.readFileSync(f.repoFile, 'utf8')]).toEqual(before);
    expect(f.journal.entries).toEqual([]);
  });

  it('returns read-only results for hosts that cannot write and for global without a writer', async () => {
    const f = fixture();
    const readOnly = createConfigStore({
      path,
      level: 'host',
      fs: { ...f.env, writeFile: undefined } as unknown as typeof f.env,
      context,
      homeDirectory: f.home,
      environment: {},
    });
    expect(await readOnly.set('host', ['models', 'defaultTier'], 'fast')).toMatchObject({
      applied: false,
      reason: 'read-only-host',
    });
    expect(fs.existsSync(f.hostFile)).toBe(false);
    expect(await f.host().set('global', ['models', 'defaultTier'], 'fast')).toEqual({
      applied: false,
      reason: 'global-read-only',
      message: expect.any(String),
      yaml: 'models:\n  defaultTier: fast\n',
      remove: [],
    });
    const writes: unknown[] = [];
    const withWriter = f.host({
      globalWriter: () => ({ write: async (edits: unknown) => (writes.push(edits), { hash: 'h1' }) }),
    });
    expect(await withWriter.unset('global', ['voice', 'language'])).toEqual({
      applied: true,
      layer: 'global',
      hash: 'h1',
    });
    expect(writes).toEqual([[{ keyPath: ['voice', 'language'] }]]);
  });

  it('journals session overrides, survives a new store and a refresh, and feeds PO_CONFIG_CONTRACT', async () => {
    const f = fixture();
    fs.writeFileSync(f.hostFile, 'subagents:\n  model: a/host\n');
    const session = f.session();
    expect(
      await session.edit({
        layer: 'session',
        edits: [
          { keyPath: ['subagents', 'model'], value: 'standard' },
          { keyPath: ['subagents', 'agents', 'po.scout', 'thinking'], value: 'low' },
        ],
      }),
    ).toMatchObject({ applied: true });
    expect(f.journal.entries.map(({ type }) => type)).toEqual([PO_SESSION_CONFIG_ENTRY_TYPE]);
    // A fresh store on the same journal (resume) reads the same overrides.
    const resumed = f.session();
    expect((await resumed.effective()).subagents).toEqual({
      model: 'standard',
      agents: { 'po.scout': { thinking: 'low' } },
    });
    const overrides = await readSessionConfigOverrides(f.journal);
    expect(overrides.entries).toHaveLength(2);
    const execution = {
      sessionId: 's1',
      cwd: f.repo,
      configRoot: f.repo,
      configHomeDirectory: f.home,
      environment: { HOME: f.home },
      session: f.journal,
    } as never;
    const configContext = await createNativePoConfigContext(execution, f.env, context, path);
    expect(configContext.settings.subagents?.model).toBe('standard');
    const service = createPoConfigService(configContext);
    fs.writeFileSync(f.hostFile, 'subagents:\n  model: a/changed\n  thinking: high\n');
    await refreshPoConfigSettings(
      service,
      async () => await f.host().effective(),
      () => true,
    );
    expect(service.getSnapshot().settings.subagents).toMatchObject({ model: 'standard', thinking: 'high' });
    expect(await session.unset('session', ['subagents', 'model'])).toMatchObject({ applied: true });
    expect((await session.effective()).subagents?.model).toBe('a/changed');
  });

  it('announces committed writes to subscribers and through publish', async () => {
    const f = fixture();
    const local: ConfigChange[] = [];
    const host = f.host();
    host.subscribe((change) => local.push(change));
    await host.set('host', ['models', 'defaultTier'], 'fast');
    await host.set('host', ['models', 'defaultTier'], 'huge');
    expect(local).toEqual([{ layer: 'host', keys: ['models.defaultTier'] }]);
    const published: ConfigChange[] = [];
    const listeners = new Set<(change: ConfigChange) => void>();
    const session = f.session({
      publish: (change: ConfigChange) => {
        published.push(change);
        for (const listener of listeners) listener(change);
      },
      follow: (listener: (change: ConfigChange) => void) => (listeners.add(listener), () => listeners.delete(listener)),
    });
    const heard: ConfigChange[] = [];
    const stop = session.subscribe((change) => heard.push(change));
    await session.set('session', ['voice', 'language'], 'fr');
    stop();
    await session.set('session', ['voice', 'language'], 'de');
    expect(published).toHaveLength(2);
    expect(heard).toEqual([{ layer: 'session', keys: ['voice.language'] }]);
  });
});

describe('store proxy and scoped factory', () => {
  function scopeWith(bindings: Map<unknown, HierarchicalConfigService>) {
    return { resolve: <T>(contract: { key?: unknown }) => bindings.get(contract) as T | undefined };
  }

  it('re-resolves the nearest store on every call, across generation swaps', async () => {
    const f = fixture();
    const bindings = new Map<unknown, HierarchicalConfigService>();
    const proxy = createConfigStoreProxy(scopeWith(bindings) as never);
    expect(() => proxy.level).toThrow(/No Po config store/);
    await expect(proxy.effective()).rejects.toThrow(/No Po config store/);
    bindings.set(PO_HOST_CONFIG_STORE_CONTRACT, f.host());
    expect(proxy.level).toBe('host');
    bindings.set(PO_WORKSPACE_CONFIG_STORE_CONTRACT, f.workspace());
    expect(proxy.level).toBe('workspace');
    bindings.set(PO_SESSION_CONFIG_STORE_CONTRACT, f.session());
    expect(proxy.level).toBe('session');
    // A reload replaces the session binding; the same proxy now reaches the new one.
    const next = f.session();
    bindings.set(PO_SESSION_CONFIG_STORE_CONTRACT, next);
    await proxy.set('session', ['voice', 'language'], 'fr');
    expect((await next.get(['voice', 'language'])).origin).toBe('session');
  });

  it('acquireConfigStore scopes reads and writes to a prefix with a default write layer', async () => {
    const f = fixture();
    const bindings = new Map<unknown, HierarchicalConfigService>([[PO_HOST_CONFIG_STORE_CONTRACT, f.host()]]);
    const wake = acquireConfigStore(scopeWith(bindings) as never, { prefix: ['wake'], defaultWriteLayer: 'host' });
    const heard: ConfigChange[] = [];
    wake.subscribe((change) => heard.push(change));
    expect(await wake.value()).toBeUndefined();
    expect(await wake.set(['planner', 'model'], 'strong')).toMatchObject({ applied: true, layer: 'host' });
    expect(
      await wake.edit({
        edits: [
          { keyPath: ['evaluator', 'models'], value: ['fast', 'a/b'] },
          { keyPath: ['evaluator', 'enabled'], value: true },
        ],
      }),
    ).toMatchObject({ applied: true });
    expect(await wake.value()).toEqual({
      planner: { model: 'strong' },
      evaluator: { models: ['fast', 'a/b'], enabled: true },
    });
    expect((await wake.get(['planner', 'model'])).origin).toBe('host');
    await wake.unset(['planner']);
    expect(await wake.value()).toEqual({ evaluator: { models: ['fast', 'a/b'], enabled: true } });
    expect(heard.map(({ keys }) => keys)).toEqual([
      ['wake.planner.model'],
      ['wake.evaluator.models', 'wake.evaluator.enabled'],
      ['wake.planner'],
    ]);
  });
});
