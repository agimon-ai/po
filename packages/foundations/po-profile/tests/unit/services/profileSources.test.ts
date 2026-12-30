import type { AgentProfile, InlineProfileInput } from '@agimon-ai/po-config/profiles';
import { PoServerScope } from '@agimon-ai/po-core/serverPlugin';
import { Effect } from 'effect';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { PROFILE_SOURCES_SERVICE } from '../../../src/constants/profileSources';
import {
  createProfileSources,
  findProfile,
  mergeProfiles,
  PROFILE_SOURCES_CONTRACT,
  ProfileSourcesService,
  readProfileSources,
  sessionProfileScope,
  withProviderBrowser,
} from '../../../src/services/profileSources';
import type { ProfileSources } from '../../../src/services/profileSources/type';

const openScopes: PoServerScope[] = [];

afterEach(async () => {
  for (const scope of openScopes.splice(0)) await scope.dispose();
});

/** Binds `source` on a host scope as the host root does; `fiber.dispose` releases the binding. */
async function publishSources(source: ProfileSources) {
  const context = await PoServerScope.open('host');
  openScopes.push(context);
  const release = await context.bind(PROFILE_SOURCES_CONTRACT, new ProfileSourcesService(source));
  return { context, fiber: { dispose: release } };
}

const input = (name: string, text = `${name} persona.`): InlineProfileInput => ({
  name,
  source: `test:${name}`,
  files: { 'SOUL.md': text },
});

const fileProfile = (name: string): AgentProfile => ({
  name,
  persona: `agents/${name}`,
  personaRoot: '/repo',
  env: {},
});

describe('profile sources', () => {
  it('fills only a matching scoped browser binding without replacing file persona or granting env access', () => {
    const sources = createProfileSources();
    const integration = {
      provider: 'mail',
      organizationId: 'org',
      mailboxId: 'box',
      credentialRef: 'ref',
      secrets: {},
    };
    const profile = { ...fileProfile('ada'), integration };
    const scope = { workspaceId: 'workspace' };
    const allowedOrigins = ['https://example.org'];
    const browser = { profileName: 'ada', allowedOrigins };
    const secrets = {
      LOGIN: { credentialId: 'login', field: 'password', purposes: ['browser', 'env'], allowedOrigins },
    };
    const stop = sources.register('mail', {
      list: () => [],
      browserBinding: (name, current) =>
        name === 'ada' && current === scope ? { ...integration, secrets, browser } : undefined,
    });
    expect(withProviderBrowser(profile, sources, scope)).toMatchObject({
      persona: profile.persona,
      integration: { browser: { profileName: 'ada' }, secrets: { LOGIN: { purposes: ['browser'], allowedOrigins } } },
    });
    expect(withProviderBrowser(profile, sources)).toBe(profile);
    expect(withProviderBrowser(profile, sources, { workspaceId: 'other' })).toBe(profile);
    for (const override of [
      { mailboxId: 'other' },
      { organizationId: 'other' },
      { credentialRef: 'other' },
      { browser },
    ]) {
      const other = { ...profile, integration: { ...integration, ...override } };
      expect(withProviderBrowser(other, sources, scope)).toBe(other);
    }
    stop();
    expect(withProviderBrowser(profile, sources, scope)).toBe(profile);
  });

  beforeEach(() => {
    vi.clearAllMocks();
  });

  it('lists valid contributed profiles sorted by name with their persona prompt', () => {
    // Arrange
    const sources = createProfileSources();
    sources.register('mail', { list: () => [input('zed'), input('ada')] });

    // Act
    const profiles = sources.list();

    // Assert
    expect(profiles.map(({ name }) => name)).toEqual(['ada', 'zed']);
    expect(profiles[0]).toMatchObject({ persona: 'test:ada', personaRoot: '', env: {} });
    expect(profiles[0]?.personaPrompt).toContain('ada persona.');
  });

  it('skips invalid definitions, failing sources and names an earlier source holds', () => {
    // Arrange
    const sources = createProfileSources();
    sources.register('first', {
      list: () => [input('ada', 'First.'), { name: 'empty', source: 'test:empty', files: {} }],
    });
    sources.register('broken', {
      list: () => {
        throw new Error('offline');
      },
    });
    sources.register('second', { list: () => [input('ada', 'Second.'), input('bo')] });

    // Act
    const profiles = sources.list();

    // Assert
    expect(profiles.map(({ name }) => name)).toEqual(['ada', 'bo']);
    expect(profiles[0]?.personaPrompt).toContain('First.');
  });

  it('rejects a duplicate id and unregisters only its own source', () => {
    // Arrange
    const sources = createProfileSources();
    const unregister = sources.register('mail', { list: () => [input('ada')] });

    // Act
    const duplicate = () => sources.register('mail', { list: () => [] });
    expect(duplicate).toThrow('already registered');
    unregister();
    sources.register('mail', { list: () => [input('bo')] });
    unregister();

    // Assert
    expect(sources.list().map(({ name }) => name)).toEqual(['bo']);
  });

  it('reads each list call live so refreshed sources are visible', () => {
    // Arrange
    const sources = createProfileSources();
    const list = vi.fn((): InlineProfileInput[] => []);
    sources.register('mail', { list });

    // Act
    const before = sources.list();
    list.mockReturnValue([input('ada')]);
    const after = sources.list();

    // Assert
    expect(before).toEqual([]);
    expect(after.map(({ name }) => name)).toEqual(['ada']);
  });

  it('merges contributed profiles behind file profiles of the same name', () => {
    // Arrange
    const sources = createProfileSources();
    sources.register('mail', { list: () => [input('ada'), input('bo')] });
    const files = [fileProfile('ada'), fileProfile('cy')];

    // Act
    const merged = mergeProfiles(files, sources);

    // Assert
    expect(merged.map(({ name, persona }) => [name, persona])).toEqual([
      ['ada', 'agents/ada'],
      ['bo', 'test:bo'],
      ['cy', 'agents/cy'],
    ]);
    expect(mergeProfiles(files, undefined)).toEqual(files);
  });

  it('finds a file profile first, then a contributed one, and rejects unknown names', () => {
    // Arrange
    const sources = createProfileSources();
    sources.register('mail', { list: () => [input('ada'), input('bo')] });
    const files = [fileProfile('ada')];

    // Act
    const fromFile = findProfile(files, sources, 'ada');
    const contributed = findProfile(files, sources, 'bo');

    // Assert
    expect(fromFile.persona).toBe('agents/ada');
    expect(contributed.personaPrompt).toContain('bo persona.');
    expect(() => findProfile(files, sources, 'nobody')).toThrow('Unknown profile: nobody');
    expect(() => findProfile(files, undefined, 'bo')).toThrow('Unknown profile: bo');
  });

  it('publishes a host contract that delegates to its source and leaves with its binding', async () => {
    // Arrange
    const source = createProfileSources();
    const { context, fiber } = await publishSources(source);

    // Act
    const published = readProfileSources(context);
    const unregister = published?.register('mail', { list: () => [input('ada')] });
    const listed = published?.list().map(({ name }) => name);
    unregister?.();
    await fiber.dispose();

    // Assert
    expect(listed).toEqual(['ada']);
    expect(source.list()).toEqual([]);
    expect(PROFILE_SOURCES_CONTRACT.name).toBe(PROFILE_SOURCES_SERVICE);
    expect(context.resolve(PROFILE_SOURCES_CONTRACT)).toBeUndefined();
    expect(readProfileSources(context)).toBeUndefined();
  });

  it('passes the reading workspace to every source through a scoped view', async () => {
    // Arrange
    const { context, fiber } = await publishSources(createProfileSources());
    const list = vi.fn((scope?: { workspaceId?: string }) =>
      scope?.workspaceId === 'agiflow' ? [input('ada')] : [input('ada'), input('bo')],
    );
    readProfileSources(context)?.register('mail', { list });

    // Act
    const scoped = readProfileSources(context, { workspaceId: 'agiflow' })
      ?.list()
      .map(({ name }) => name);
    const unscoped = readProfileSources(context)
      ?.list()
      .map(({ name }) => name);
    await fiber.dispose();

    // Assert
    expect(scoped).toEqual(['ada']);
    expect(unscoped).toEqual(['ada', 'bo']);
    expect(list).toHaveBeenNthCalledWith(1, { workspaceId: 'agiflow' });
    expect(list).toHaveBeenNthCalledWith(2, undefined);
  });
});

describe('profile source readiness and defaults', () => {
  const signal = () => new AbortController().signal;

  it('bounds mounted readiness and reports only failed ids in registration order', async () => {
    const sources = createProfileSources({ runExit: Effect.runPromiseExit });
    const started: number[] = [];
    let release!: () => void;
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    for (let i = 0; i < 12; i++) {
      sources.register(String(i), {
        list: () => [],
        ready: () => {
          started.push(i);
          if (i === 10) throw new Error('private');
          return gate.then(() => {
            if (i === 3) throw new Error('private');
          });
        },
      });
    }
    const waiting = sources.ready(undefined, signal());
    await vi.waitFor(() => expect(started).toHaveLength(8));
    release();
    await expect(waiting).rejects.toThrow(/^Profile source not ready: 3, 10$/);
    expect(started).toHaveLength(12);
  });

  it('interrupts mounted readiness and never starts queued sources after cancellation', async () => {
    const sources = createProfileSources({ runExit: Effect.runPromiseExit });
    const controller = new AbortController();
    const signals: AbortSignal[] = [];
    for (let i = 0; i < 9; i++) {
      sources.register(String(i), {
        list: () => [],
        ready: (_, active) => {
          signals.push(active);
          return new Promise(() => {});
        },
      });
    }
    const waiting = sources.ready(undefined, controller.signal);
    await vi.waitFor(() => expect(signals).toHaveLength(8));
    controller.abort(new Error('cancelled'));
    await expect(waiting).rejects.toThrow('cancelled');
    expect(signals).toHaveLength(8);
    expect(signals.every((active) => active.aborted)).toBe(true);
  });

  it('treats a source without hooks as ready with no default', async () => {
    const sources = createProfileSources();
    sources.register('legacy', { list: () => [input('ada')] });

    await expect(sources.ready(undefined, signal())).resolves.toBeUndefined();
    await expect(sources.defaultProfile({ workspaceId: 'ws' }, signal())).resolves.toBeUndefined();
  });

  it('waits for every source together, passing the scope and signal to each', async () => {
    const sources = createProfileSources();
    const finish: (() => void)[] = [];
    const ready = vi.fn(
      () =>
        new Promise<void>((resolveReady) => {
          finish.push(resolveReady);
        }),
    );
    sources.register('one', { list: () => [], ready });
    sources.register('two', { list: () => [], ready });
    const controller = new AbortController();

    const waiting = vi.fn();
    void sources.ready({ workspaceId: 'ws' }, controller.signal).then(waiting);
    await Promise.resolve();
    expect(ready).toHaveBeenCalledTimes(2);
    expect(ready).toHaveBeenCalledWith({ workspaceId: 'ws' }, controller.signal);
    finish[0]?.();
    await Promise.resolve();
    expect(waiting).not.toHaveBeenCalled();
    finish[1]?.();
    await vi.waitFor(() => expect(waiting).toHaveBeenCalledTimes(1));
  });

  it('rejects once every source settled when one failed, naming the source and nothing else', async () => {
    const sources = createProfileSources();
    const slow = vi.fn(async () => undefined);
    sources.register('broken', {
      list: () => [],
      ready: async () => {
        throw new Error('secret-SENTINEL');
      },
    });
    sources.register('sync', {
      list: () => [],
      ready: () => {
        throw new Error('sync secret-SENTINEL');
      },
    });
    sources.register('fine', { list: () => [], ready: slow });

    const failure = await sources.ready(undefined, signal()).catch((error: unknown) => error);

    expect(failure).toBeInstanceOf(Error);
    expect((failure as Error).message).toContain('broken');
    expect((failure as Error).message).toContain('sync');
    expect((failure as Error).message).not.toContain('fine');
    expect((failure as Error).message).not.toContain('SENTINEL');
    expect(slow).toHaveBeenCalledTimes(1);
  });

  it('returns the first default in registration order and asks no later source', async () => {
    const sources = createProfileSources();
    const later = vi.fn(() => 'zed');
    sources.register('quiet', { list: () => [], defaultProfile: () => undefined });
    sources.register('legacy', { list: () => [] });
    sources.register('first', { list: () => [], defaultProfile: async () => 'ada' });
    sources.register('later', { list: () => [], defaultProfile: later });
    const controller = new AbortController();

    const chosen = await sources.defaultProfile({ workspaceId: 'ws' }, controller.signal);

    expect(chosen).toBe('ada');
    expect(later).not.toHaveBeenCalled();
  });

  it('stops at a source that cannot honor its default instead of asking the next', async () => {
    const sources = createProfileSources();
    const next = vi.fn(() => 'zed');
    sources.register('broken', {
      list: () => [],
      defaultProfile: async () => {
        throw new Error('unavailable');
      },
    });
    sources.register('next', { list: () => [], defaultProfile: next });

    await expect(sources.defaultProfile({ workspaceId: 'ws' }, signal())).rejects.toThrow('unavailable');
    expect(next).not.toHaveBeenCalled();
  });

  it('reports which source holds each valid profile, keeping the first holder of a name', () => {
    const sources = createProfileSources();
    sources.register('first', { list: () => [input('ada'), { name: 'empty', source: 'test:empty', files: {} }] });
    sources.register('second', { list: () => [input('ada'), input('bo')] });

    const sourced = sources.listSourced();

    expect(sourced.map(({ sourceId, profile }) => [sourceId, profile.name])).toEqual([
      ['first', 'ada'],
      ['second', 'bo'],
    ]);
    expect(sources.list().map(({ name }) => name)).toEqual(['ada', 'bo']);
  });

  it('forwards readiness and defaults through a scoped view as that workspace', async () => {
    const { context, fiber } = await publishSources(createProfileSources());
    const ready = vi.fn(async () => undefined);
    const defaultProfile = vi.fn(() => 'ada');
    const published = readProfileSources(context);
    published?.register('mail', { list: () => [input('ada')], ready, defaultProfile });
    const controller = new AbortController();

    const view = readProfileSources(context, { workspaceId: 'agiflow' });
    await view?.ready({ workspaceId: 'other' }, controller.signal);
    const chosen = await view?.defaultProfile(undefined, controller.signal);
    const sourced = view?.listSourced().map(({ sourceId }) => sourceId);
    await fiber.dispose();

    expect(chosen).toBe('ada');
    expect(sourced).toEqual(['mail']);
    expect(ready).toHaveBeenCalledWith({ workspaceId: 'agiflow' }, controller.signal);
    expect(defaultProfile).toHaveBeenCalledWith({ workspaceId: 'agiflow' }, controller.signal);
  });

  it('delegates readiness and defaults through the published service', async () => {
    const { context, fiber } = await publishSources(createProfileSources());
    const published = readProfileSources(context);
    published?.register('mail', { list: () => [], ready: async () => undefined, defaultProfile: () => 'ada' });

    await expect(published?.ready(undefined, signal())).resolves.toBeUndefined();
    await expect(published?.defaultProfile({ workspaceId: 'ws' }, signal())).resolves.toBe('ada');
    await fiber.dispose();
  });
  it('skips unready scoped sources, forwards onChange/isScopeReady/isSourceReady/hasLoadFailure, and disposes on unregister', async () => {
    const sources = createProfileSources();
    let ready = false;
    let notify: (() => void) | undefined;
    const stopChange = vi.fn();
    const unregister = sources.register('mail', {
      list: () => [input('ada')],
      isScopeReady: (scope) => (scope?.workspaceId === 'ws-1' ? ready : true),
      hasLoadFailure: (_scope, ref) => ref === 'ref-1',
      onChange: (cb) => {
        notify = cb;
        return stopChange;
      },
    });
    const received = vi.fn();
    const stopSub = sources.onChange!(received);

    expect(sources.list({ workspaceId: 'ws-1' })).toEqual([]);
    expect(sources.list()).toHaveLength(1);
    expect(sources.isScopeReady!({ workspaceId: 'ws-1' })).toBe(false);
    expect(sources.isSourceReady!('mail', { workspaceId: 'ws-1' })).toBe('unready');
    expect(sources.isSourceReady!('missing', { workspaceId: 'ws-1' })).toBe('missing');
    expect(sources.hasLoadFailure!({ workspaceId: 'ws-1' }, 'ref-1')).toBe(true);
    expect(sources.hasLoadFailure!({ workspaceId: 'ws-1' }, 'ref-2')).toBe(false);

    ready = true;
    expect(sources.list({ workspaceId: 'ws-1' }).map((p) => p.name)).toEqual(['ada']);
    expect(sources.isSourceReady!('mail', { workspaceId: 'ws-1' })).toBe('ready');

    notify?.();
    expect(received).toHaveBeenCalledTimes(1);

    unregister();
    expect(stopChange).toHaveBeenCalledTimes(1);
    stopSub();

    expect(sessionProfileScope({ workspaceId: 'ws-1' })).toEqual({ workspaceId: 'ws-1' });
    expect(sessionProfileScope({ workspaceId: 'ws-1', workspaceKind: 'session' })).toBeUndefined();
    expect(sessionProfileScope({})).toBeUndefined();

    // Throwing source hooks fail closed and never break other listeners.
    const { context: ctx, fiber } = await publishSources(createProfileSources());
    const svc = readProfileSources(ctx)!;
    svc.register('flaky', {
      list: () => [input('ada')],
      isScopeReady: () => {
        throw new Error('bad ready');
      },
      hasLoadFailure: () => {
        throw new Error('bad failure');
      },
      onChange: () => {
        throw new Error('bad subscribe');
      },
    });
    const scoped = readProfileSources(ctx, { workspaceId: 'ws-1' })!;
    expect(scoped.list()).toEqual([]);
    expect(scoped.isScopeReady?.()).toBe(false);
    expect(scoped.isSourceReady?.('flaky')).toBe('unready');
    expect(scoped.hasLoadFailure?.(undefined, 'r')).toBe(true);
    const stopSvc = scoped.onChange?.(() => undefined);
    stopSvc?.();
    await fiber.dispose();
  });
});
