import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type {
  PoHeadlessCapabilitySnapshot,
  PoHeadlessResource,
  PoHeadlessSelection,
} from '@agimon-ai/po-core/headless';
import { BACKGROUND_CONTEXT, FileError, type FileSystem } from '@agimon-ai/po-core/platform';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createProfileMemoryNamespace } from '../../../src/services/profileMemoryNamespace';
import type { ProfileRuntime } from '../../../src/services/profileRuntime/type';
import {
  createProfileScriptStore,
  readSavedRun,
  registerProfileScripts,
} from '../../../src/services/profileScriptStore';
import { publishProfileSkills, takenSkillNames } from '../../../src/services/profileSkillPublisher';
import { createProfileSkillStore, formatProfileSkill, skillRevision } from '../../../src/services/profileSkillStore';
import { fixture } from './profileMemoryTestSupport';

const testPath = createNodePlatform().path;

const roots: string[] = [];
afterEach(async () => {
  await Promise.all(roots.splice(0).map((root) => fs.rm(root, { recursive: true, force: true })));
});

const ok = <T>(value: T) => ({ ok: true as const, value });
const failed = (error: unknown) => {
  const code = (error as { code?: string }).code === 'ENOENT' ? 'not_found' : 'unknown';
  return { ok: false as const, error: new FileError({ code: code as 'not_found', message: String(error) }) };
};
const attempt = async <T>(run: () => Promise<T>) => {
  try {
    return ok(await run());
  } catch (error) {
    return failed(error);
  }
};

/** The FileSystem calls the store makes, over real disk in a temporary folder. */
function diskFileSystem(): FileSystem {
  return {
    listDir: (dir: string) =>
      attempt(async () =>
        (await fs.readdir(dir, { withFileTypes: true })).map((entry) => ({
          name: entry.name,
          kind: entry.isDirectory() ? 'directory' : 'file',
        })),
      ),
    openBinaryReader: (file: string) =>
      attempt(async () => {
        const bytes = new Uint8Array(await fs.readFile(file));
        const info = ok({ size: bytes.length, mtimeMs: 1 });
        return {
          info: async () => info,
          read: async (start: number, length: number) => ok(bytes.subarray(start, start + length)),
          close: async () => undefined,
        };
      }),
    createDir: (dir: string) => attempt(() => fs.mkdir(dir, { recursive: true })),
    writeFile: (file: string, content: string | Uint8Array) => attempt(() => fs.writeFile(file, content)),
    renameFile: (from: string, to: string) => attempt(() => fs.rename(from, to)),
    remove: (target: string) => attempt(() => fs.rm(target, { recursive: true, force: true })),
  } as unknown as FileSystem;
}

async function skillStore() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-profile-skills-'));
  roots.push(directory);
  return {
    directory,
    store: createProfileSkillStore({ path: testPath, fs: diskFileSystem(), directory, context: BACKGROUND_CONTEXT }),
  };
}

const file = (name: string, description = 'Use when releasing.') => formatProfileSkill(name, description, '1. Tag.');
/** The rejection message, settled at once so no rejection goes unhandled. */
const failure = (call: unknown) =>
  Promise.resolve(call).then(
    () => 'resolved',
    (error: unknown) => (error instanceof Error ? error.message : String(error)),
  );

describe('profileSkillStore', () => {
  it('creates, lists, replaces and removes a skill with revision checks', async () => {
    // Arrange
    const { directory, store } = await skillStore();
    const changes: string[] = [];
    store.subscribe((profile) => changes.push(profile));

    // Act
    const created = await store.write('Work', 'release', file('release'));

    // Assert
    expect(await fs.readFile(path.join(directory, 'Work', 'release', 'SKILL.md'), 'utf8')).toBe(file('release'));
    expect(await store.list('Work')).toEqual([created]);
    expect(await store.list('Home')).toEqual([]);
    await expect(store.write('Work', 'release', file('release', 'Other.'))).rejects.toThrow('already exists');
    await expect(store.write('Work', 'release', file('release', 'Other.'), 'stale')).rejects.toThrow('changed');
    const replaced = await store.write('Work', 'release', file('release', 'Other.'), created.revision);
    expect(replaced.description).toBe('Other.');
    await expect(store.remove('Work', 'release', created.revision)).rejects.toThrow('changed');
    await store.remove('Work', 'release', replaced.revision);
    expect(await store.list('Work')).toEqual([]);
    expect(changes).toEqual(['Work', 'Work', 'Work']);
  });

  it('keeps profile names and skill names inside the folder', async () => {
    // Arrange
    const { directory, store } = await skillStore();

    // Act
    await store.write('a/b', 'release', file('release'));

    // Assert
    expect(await fs.readdir(directory)).toEqual(['a%2Fb']);
    await expect(store.write('..', 'release', file('release'))).rejects.toThrow('cannot hold skills');
    await expect(store.write('Work', '../x', file('../x'))).rejects.toThrow('skill name');
    await expect(store.write('Work', 'release', file('other'))).rejects.toThrow('frontmatter');
  });

  it('skips a hand-edited file whose name disagrees with its folder', async () => {
    // Arrange
    const { directory, store } = await skillStore();
    await fs.mkdir(path.join(directory, 'Work', 'release'), { recursive: true });
    await fs.writeFile(path.join(directory, 'Work', 'release', 'SKILL.md'), file('deploy'));

    // Act
    const listed = await store.list('Work');

    // Assert
    expect(listed).toEqual([]);
  });
});

interface Skills {
  listSkills(): Promise<{ name: string; revision: string }[]>;
  saveSkill(input: unknown): Promise<{ name: string; revision: string }>;
  forgetSkill(input: unknown): Promise<unknown>;
}

async function namespaceSetup() {
  const { store: memoryStore } = await fixture();
  const { store } = await skillStore();
  let selection: { profileName?: string; generation: number; env?: Record<string, string> } = {
    profileName: 'Work',
    generation: 1,
    env: { TOKEN: 'sk-secret-1234' },
  };
  let taken: ReadonlySet<string> | undefined = new Set(['repo-skill']);
  const runtime = { readSelection: () => ({ ...selection, signal: new AbortController().signal }) } as ProfileRuntime;
  const namespace: PoCodemodeNamespace = createProfileMemoryNamespace({
    store: memoryStore,
    runtime,
    sessionId: 's1',
    assertAvailable: () => {},
    skills: { store, taken: () => taken },
  });
  const policy = namespace.approval?.saveSkill;
  if (!policy?.resolve) throw new Error('saveSkill has no approval policy');
  const bind = (run: { caller?: 'main' | 'child'; approved?: boolean } = {}) =>
    namespace.bind({
      sessionId: 's1',
      signal: new AbortController().signal,
      onDispose: () => {},
      caller: run.caller ?? 'main',
      ...(run.approved ? { approvedCall: { approvalId: 'a1' } } : {}),
    } as never) as unknown as Skills;
  return {
    store,
    policy,
    resolve: policy.resolve.bind(policy),
    bind,
    select: (next: typeof selection) => (selection = next),
    setTaken: (next: ReadonlySet<string> | undefined) => (taken = next),
  };
}

describe('memory skill members', () => {
  it('saves only the pinned, redacted file after approval', async () => {
    // Arrange
    const { resolve, policy, bind } = await namespaceSetup();
    const input = { name: 'release', description: 'Use when releasing.', body: 'Run with sk-secret-1234.' };

    // Act
    const [pinned] = await resolve([input]);
    const shown = await policy.describe(input, { arguments: [pinned] });
    const saved = await bind({ approved: true }).saveSkill(pinned);

    // Assert
    expect(shown.content).toContain('Run with [redacted].');
    expect(shown.content).not.toContain('sk-secret');
    expect(pinned).toMatchObject({ profile: 'Work', fileRevision: saved.revision });
    expect(await bind().listSkills()).toEqual([
      { name: 'release', description: 'Use when releasing.', revision: saved.revision },
    ]);
  });

  it('refuses a save without approval, from a subagent, or before the person is asked', async () => {
    // Arrange
    const { resolve, policy, bind } = await namespaceSetup();
    const [pinned] = await resolve([{ name: 'release', description: 'Use when releasing.', body: 'Tag.' }]);

    // Act
    const unapproved = await failure(bind().saveSkill(pinned));
    const child = await failure(bind({ caller: 'child', approved: true }).saveSkill(pinned));

    // Assert
    expect(unapproved).toContain('approves');
    expect(child).toContain('main agent');
    expect(() => policy.applies?.({}, { arguments: [], delegated: true })).toThrow('main agent');
  });

  it('refuses replay after a profile switch, a changed file or a new name clash', async () => {
    // Arrange
    const { resolve, bind, select, setTaken } = await namespaceSetup();
    const [pinned] = (await resolve([{ name: 'release', description: 'Use when releasing.', body: 'Tag.' }])) as [
      Record<string, unknown>,
    ];
    const approved = bind({ approved: true });

    // Act
    select({ profileName: 'Home', generation: 2 });
    const switched = await failure(approved.saveSkill(pinned));
    select({ profileName: 'Work', generation: 3 });
    const edited = await failure(approved.saveSkill({ ...pinned, body: 'Something else.' }));
    setTaken(new Set(['release']));
    const clashing = await failure(approved.saveSkill(pinned));

    // Assert
    expect(switched).toContain('profile changed');
    expect(edited).toContain('differs');
    expect(clashing).toContain('Another skill');
  });

  it('refuses names taken in the session and stale revisions before asking', async () => {
    // Arrange
    const { resolve, store, setTaken } = await namespaceSetup();
    await store.write('Work', 'release', file('release'));

    // Act
    const taken = await failure(resolve([{ name: 'repo-skill', description: 'Use.', body: 'x' }]));
    const exists = await failure(resolve([{ name: 'release', description: 'Use.', body: 'x' }]));
    const stale = await failure(
      resolve([{ name: 'release', description: 'Use.', body: 'x', expectedRevision: 'old' }]),
    );
    setTaken(undefined);
    const busy = await failure(resolve([{ name: 'deploy', description: 'Use.', body: 'x' }]));

    // Assert
    expect(taken).toContain('Another skill');
    expect(exists).toContain('another revision');
    expect(stale).toContain('another revision');
    expect(busy).toContain('updating');
  });

  it('forgets a skill by revision, main agent only, without approval', async () => {
    // Arrange
    const { store, bind } = await namespaceSetup();
    const saved = await store.write('Work', 'release', file('release'));

    // Act
    const child = await failure(
      bind({ caller: 'child' }).forgetSkill({ name: 'release', expectedRevision: saved.revision }),
    );
    await bind().forgetSkill({ name: 'release', expectedRevision: saved.revision });

    // Assert
    expect(child).toContain('main agent');
    expect(await store.list('Work')).toEqual([]);
  });
});

/** A host double: registered resources plus a capability list that mirrors them. */
function hostDouble(declared: { source: string; name: string }[]) {
  const resources = new Map<number, PoHeadlessResource>();
  const listeners = new Set<(selection: PoHeadlessSelection) => void | Promise<void>>();
  const dispatchWaiters = new Set<{ resolve: () => void; reject: (error: unknown) => void; signal?: AbortSignal }>();
  let next = 0;
  let ready = true;
  const flushDispatchWaiters = () => {
    if (!ready) return;
    for (const waiter of dispatchWaiters) {
      dispatchWaiters.delete(waiter);
      waiter.resolve();
    }
  };
  const context = { selection: { domains: [], profile: undefined as string | undefined } };
  const agent = {
    context,
    inspectCapabilities: (): PoHeadlessCapabilitySnapshot => ({
      revision: 1,
      ready,
      capabilities: ready
        ? [
            ...declared.map((entry) => ({ ...entry, kind: 'skill' as const, active: false, discoverable: false })),
            ...[...resources.values()].map((resource) => ({
              source: '@agimon-ai/po-profile',
              name: resource.name,
              kind: 'skill' as const,
              active: true,
              discoverable: true,
            })),
          ]
        : [],
    }),
    awaitDispatchReady: (options?: { signal?: AbortSignal }): Promise<void> => {
      if (options?.signal?.aborted) {
        return Promise.reject(options.signal.reason ?? new Error('Aborted'));
      }
      if (ready) return Promise.resolve();
      return new Promise<void>((resolve, reject) => {
        const waiter = { resolve, reject, signal: options?.signal };
        dispatchWaiters.add(waiter);
        const onAbort = () => {
          dispatchWaiters.delete(waiter);
          reject(options?.signal?.reason ?? new Error('Aborted'));
        };
        options?.signal?.addEventListener('abort', onAbort, { once: true });
      });
    },
    registerResource: (resource: PoHeadlessResource) => {
      const id = next++;
      resources.set(id, resource);
      return { dispose: () => resources.delete(id) };
    },
    subscribeSelection: (listener: (selection: PoHeadlessSelection) => void | Promise<void>) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return {
    agent: agent as never,
    ready: () => ready,
    dispatchWaiterCount: () => dispatchWaiters.size,
    names: () => [...resources.values()].map((resource) => resource.name).sort(),
    resources,
    setReady: (value: boolean) => {
      ready = value;
      if (value) flushDispatchWaiters();
    },
    select: async (profile: string | undefined) => {
      context.selection = { ...context.selection, profile };
      for (const listener of listeners) await listener(context.selection as unknown as PoHeadlessSelection);
    },
  };
}

describe('publishProfileSkills', () => {
  it('follows the selected profile and its saves, and skips names other packages declare', async () => {
    // Arrange
    const { store } = await skillStore();
    await store.write('Work', 'release', file('release'));
    await store.write('Work', 'repo-skill', file('repo-skill'));
    const host = hostDouble([{ source: '@agimon-ai/po-skill', name: 'repo-skill' }]);
    const logs: string[] = [];
    const publisher = publishProfileSkills({
      invocation: { runExit: Effect.runPromiseExit },
      agent: host.agent,
      store,
      log: (message) => logs.push(message),
    });

    // Act
    await host.select('Work');
    const work = host.names();
    // A save reaches the session through the store's change event, not a selection.
    await store.write('Work', 'deploy', file('deploy'));
    await vi.waitFor(() => expect(host.names()).toEqual(['deploy', 'release']));
    const saved = host.names();
    await host.select('Home');
    const home = host.names();
    await host.select('Work');
    const back = host.names();
    publisher.dispose();

    // Assert
    expect(work).toEqual(['release']);
    expect(saved).toEqual(['deploy', 'release']);
    expect(home).toEqual([]);
    expect(back).toEqual(['deploy', 'release']);
    expect(host.names()).toEqual([]);
    expect(logs.some((message) => message.includes('repo-skill'))).toBe(true);
  });

  it('does not re-register on a repeated selection, and retries after a transition', async () => {
    // Arrange
    const { store } = await skillStore();
    await store.write('Work', 'release', file('release'));
    const host = hostDouble([]);
    host.setReady(false);
    publishProfileSkills({ invocation: { runExit: Effect.runPromiseExit }, agent: host.agent, store, log: () => {} });

    // Act
    await host.select('Work');
    const during = host.names();
    host.setReady(true);
    await host.select('Work');
    const first = [...host.resources.keys()];
    await host.select('Work');
    const repeated = [...host.resources.keys()];

    // Assert
    expect(during).toEqual([]);
    expect(first).toHaveLength(1);
    expect(repeated).toEqual(first);
  });

  it('settles only once the host reports dispatch ready, without polling', async () => {
    // Arrange
    const { store } = await skillStore();
    const host = hostDouble([]);
    const publisher = publishProfileSkills({
      invocation: { runExit: Effect.runPromiseExit },
      agent: host.agent,
      store,
      log: () => {},
    });
    await host.select('Work');

    // Act: awaitDispatchReady stays pending until the host commits the new selection.
    await store.write('Work', 'release', file('release'));
    host.setReady(false);
    let settled = false;
    const waiting = publisher.settle().then(() => {
      settled = true;
    });
    await vi.waitFor(() => expect(host.dispatchWaiterCount()).toBe(1));
    expect(settled).toBe(false);
    host.setReady(true);
    await waiting;

    // Assert
    expect(settled).toBe(true);
    expect(host.ready()).toBe(true);
    expect(host.dispatchWaiterCount()).toBe(0);
    publisher.dispose();
  });

  it('aborts outstanding awaitDispatchReady wait on disposal without polling timers', async () => {
    const { store } = await skillStore();
    const host = hostDouble([]);
    const publisher = publishProfileSkills({
      invocation: { runExit: Effect.runPromiseExit },
      agent: host.agent,
      store,
      log: () => {},
    });
    await host.select('Work');
    host.setReady(false);
    const waiting = publisher.settle();
    await vi.waitFor(() => expect(host.dispatchWaiterCount()).toBe(1));
    publisher.dispose();
    await waiting;
    expect(host.dispatchWaiterCount()).toBe(0);
  });

  it('reads the current file when the agent opens the skill', async () => {
    // Arrange
    const { store } = await skillStore();
    const created = await store.write('Work', 'release', file('release'));
    const host = hostDouble([]);
    publishProfileSkills({ invocation: { runExit: Effect.runPromiseExit }, agent: host.agent, store, log: () => {} });
    await host.select('Work');

    // Act
    const [resource] = [...host.resources.values()];
    const text = await resource?.read({} as never);

    // Assert
    expect(resource).toMatchObject({ kind: 'skill', name: 'release', path: created.path });
    expect(text).toBe(file('release'));
    expect(await skillRevision(text ?? '')).toBe(created.revision);
  });
});

describe('takenSkillNames', () => {
  it('counts every declaration except the profile skills this session publishes', () => {
    // Arrange
    const snapshot: PoHeadlessCapabilitySnapshot = {
      revision: 1,
      ready: true,
      capabilities: [
        { source: '@agimon-ai/po-profile', name: 'release', kind: 'skill', active: true, discoverable: true },
        {
          source: '@agimon-ai/po-profile',
          name: 'codemode-how-to-memory',
          kind: 'skill',
          active: true,
          discoverable: true,
        },
        { source: '@agimon-ai/po-skill', name: 'release', kind: 'skill', active: false, discoverable: false },
        { source: '@agimon-ai/po-x', name: 'tool-a', kind: 'tool', active: true, discoverable: true },
      ],
    };

    // Act
    const taken = takenSkillNames(snapshot, new Set(['release']));

    // Assert
    expect([...taken].sort()).toEqual(['codemode-how-to-memory', 'release']);
  });
});

async function scriptStore() {
  const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-profile-scripts-'));
  roots.push(directory);
  return {
    directory,
    store: createProfileScriptStore({ path: testPath, fs: diskFileSystem(), directory, context: BACKGROUND_CONTEXT }),
  };
}

describe('profileScriptStore', () => {
  it('preserves leading BOM revisions and refuses malformed UTF-8 files', async () => {
    // Arrange
    const { store } = await scriptStore();
    const place = { profile: 'Work' };
    const source = '\uFEFFreturn 1;';
    const saved = await store.write(place, 'bom', source);
    await fs.writeFile(path.join(store.folder(place), 'invalid.ts'), new Uint8Array([0xff]));

    // Act
    const read = await store.read(place, 'bom');
    const replaced = await store.write(place, 'bom', 'return 2;', saved.revision);

    // Assert
    expect(read).toBe(source);
    expect(replaced.revision).toBe(await skillRevision('return 2;'));
    await expect(store.read(place, 'invalid')).rejects.toThrow();
  });

  it('reports failed pending cleanup without undoing publication', async () => {
    // Arrange
    const { directory } = await scriptStore();
    const disk = diskFileSystem();
    const store = createProfileScriptStore({ path: testPath, fs: disk, directory, context: BACKGROUND_CONTEXT });
    const place = { profile: 'Work', session: 's1' };
    const pending = await store.write(place, 'greet', 'return 1;');
    vi.spyOn(disk, 'remove').mockResolvedValue({
      ok: false,
      error: new FileError({ code: 'unknown', message: 'cleanup failed' }),
    });

    // Act
    const result = await store.promote({
      ...place,
      name: 'greet',
      pendingRevision: pending.revision,
      permanentRevision: null,
    });

    // Assert
    expect(result.pendingRemoved).toBe(false);
    expect(await store.read({ profile: 'Work' }, 'greet')).toBe('return 1;');
    expect(await store.read(place, 'greet')).toBe('return 1;');
  });

  it('rechecks queued mutation guards and cancellation before touching files', async () => {
    // Arrange
    const { store } = await scriptStore();
    const place = { profile: 'Work', session: 's1' };
    const pending = await store.write(place, 'greet', 'return 1;');
    const controller = new AbortController();
    const guard = vi.fn(() => {
      throw new Error('profile changed');
    });

    // Act
    const replace = store.write(place, 'greet', 'return 2;', pending.revision, guard);
    const remove = store.remove(place, 'greet', pending.revision, controller.signal);
    const promote = store.promote(
      { ...place, name: 'greet', pendingRevision: pending.revision, permanentRevision: null },
      controller.signal,
    );
    controller.abort();

    // Assert
    await expect(replace).rejects.toThrow('profile changed');
    await expect(remove).rejects.toThrow();
    await expect(promote).rejects.toThrow();
    expect(guard).toHaveBeenCalledOnce();
    expect(await store.read(place, 'greet')).toBe('return 1;');
    expect(await store.read({ profile: 'Work' }, 'greet')).toBeUndefined();
  });

  it('keeps one file per permanent script, with revision checks, inside the profile folder', async () => {
    // Arrange
    const { directory, store } = await scriptStore();
    const work = { profile: 'a/b' };

    // Act
    const created = await store.write(work, 'greet', 'return 1;');

    // Assert
    expect(store.folder(work)).toBe(path.join(directory, 'a%2Fb'));
    expect(await fs.readFile(path.join(directory, 'a%2Fb', 'greet.ts'), 'utf8')).toBe('return 1;');
    expect(await store.list(work)).toEqual([created]);
    expect(await store.list({ profile: 'Home' })).toEqual([]);
    await expect(store.write(work, 'greet', 'return 2;')).rejects.toThrow('already exists');
    await expect(store.write(work, 'greet', 'return 2;', 'stale')).rejects.toThrow('changed');
    await expect(store.write(work, '../x', 'return 2;')).rejects.toThrow('script name');
    await expect(store.write({ profile: '..' }, 'greet', 'return 2;')).rejects.toThrow('cannot hold');
    const replaced = await store.write(work, 'greet', 'return 2;', created.revision);
    await expect(store.remove(work, 'greet', created.revision)).rejects.toThrow('changed');
    await store.remove(work, 'greet', replaced.revision);
    expect(await store.list(work)).toEqual([]);
  });

  it('keeps pending scripts per session, lists every session, and refuses bad sessions and oversized code', async () => {
    // Arrange
    const { directory, store } = await scriptStore();

    // Act
    const mine = await store.write({ profile: 'Work', session: 's-1' }, 'greet', 'return 1;');
    await store.write({ profile: 'Work', session: 's-2' }, 'deploy', 'return 2;');
    await fs.writeFile(path.join(directory, 'Work', 'pending', 's-1', 'big.ts'), 'x'.repeat(40 * 1024));

    // Assert
    expect(await store.list({ profile: 'Work' })).toEqual([]);
    expect(await store.list({ profile: 'Work', session: 's-1' })).toEqual([mine]);
    expect((await store.pending('Work')).map(({ session, name }) => `${session}/${name}`)).toEqual([
      's-1/greet',
      's-2/deploy',
    ]);
    await expect(store.write({ profile: 'Work', session: '../x' }, 'greet', 'return 1;')).rejects.toThrow(
      'cannot hold pending',
    );
    await expect(store.write({ profile: 'Work', session: 's-1' }, 'big', 'y')).rejects.toThrow('larger than');
    await expect(store.write({ profile: 'Work' }, 'huge', 'é'.repeat(20 * 1024))).rejects.toThrow('too long');
  });

  it('promotes only the reviewed revisions, publishing before removing the pending copy', async () => {
    // Arrange
    const { store } = await scriptStore();
    const pending = await store.write({ profile: 'Work', session: 's-1' }, 'greet', 'return 2;');
    const permanent = await store.write({ profile: 'Work' }, 'greet', 'return 1;');
    const base = { profile: 'Work', session: 's-1', name: 'greet', pendingRevision: pending.revision };

    // Act
    const absent = await failure(store.promote({ ...base, permanentRevision: null }));
    const stale = await failure(
      store.promote({ ...base, pendingRevision: 'old', permanentRevision: permanent.revision }),
    );
    const promoted = await store.promote({ ...base, permanentRevision: permanent.revision });

    // Assert
    expect(absent).toContain('now exists');
    expect(stale).toContain('changed since it was reviewed');
    expect(promoted).toEqual({ script: { name: 'greet', revision: pending.revision }, pendingRemoved: true });
    expect(await store.read({ profile: 'Work' }, 'greet')).toBe('return 2;');
    expect(await store.pending('Work')).toEqual([]);
  });
});

interface Scripts {
  listScripts(): Promise<{ name: string; specifier: string; status: string; revision: string }[]>;
  saveScript(input: unknown): Promise<{ name: string; specifier: string; status: string; revision: string }>;
  forgetScript(input: unknown): Promise<unknown>;
}

async function scriptSetup(saved: Record<string, string> = {}) {
  const { store: memoryStore } = await fixture();
  const { store } = await scriptStore();
  let importable = true;
  let generation = 1;
  let disposed = false;
  const env = { TOKEN: 'sk-secret-1234' };
  const controller = new AbortController();
  const activity = vi.fn();
  const readSaved = vi.fn(async (name: string) => saved[name]);
  const runtime = {
    readSelection: () => ({
      profileName: 'Work',
      generation,
      env,
      signal: new AbortController().signal,
    }),
  } as unknown as ProfileRuntime;
  const namespaceFor = (sessionId: string) =>
    createProfileMemoryNamespace({
      store: memoryStore,
      runtime,
      sessionId,
      assertAvailable: () => {
        if (disposed) throw new Error('session disposed');
      },
      scripts: { store, importable: () => importable, readSaved },
    });
  const namespace = namespaceFor('s1');
  const bindAs = (sessionId: string, caller: 'main' | 'child' = 'main') =>
    namespaceFor(sessionId).bind({
      sessionId,
      record: activity,
      signal: controller.signal,
      onDispose: () => {},
      caller,
    } as never) as unknown as Scripts;
  return {
    store,
    namespace,
    readSaved,
    bind: (caller: 'main' | 'child' = 'main') => bindAs('s1', caller),
    bindAs,
    setImportable: (next: boolean) => (importable = next),
    env,
    controller,
    activity,
    switchProfile: () => generation++,
    dispose: () => {
      disposed = true;
    },
  };
}

describe('memory script members', () => {
  it('checks profile and owning session again inside the queued write', async () => {
    // Arrange
    const setup = await scriptSetup();
    const write = setup.store.write;
    vi.spyOn(setup.store, 'write').mockImplementation((...args) => {
      setup.switchProfile();
      return write(...args);
    });

    // Act
    const switched = await failure(setup.bind().saveScript({ name: 'switch', code: 'return 1;' }));
    vi.spyOn(setup.store, 'write').mockImplementation((...args) => {
      setup.dispose();
      return write(...args);
    });
    const disposed = await failure(setup.bind().saveScript({ name: 'dispose', code: 'return 2;' }));

    // Assert
    expect(switched).toContain('profile changed');
    expect(disposed).toContain('session disposed');
    expect(await setup.store.list({ profile: 'Work', session: 's1' })).toEqual([]);
  });

  it('snapshots redaction env and does not record inline source', async () => {
    // Arrange
    const { bind, readSaved, env, store, activity } = await scriptSetup();
    readSaved.mockImplementation(async () => {
      env.TOKEN = 'new-secret';
      return 'return "sk-secret-1234";';
    });

    // Act
    await bind().saveScript({ name: 'saved', from: 'session:exec-1' });
    await bind().saveScript({ name: 'inline', code: 'return "new-secret";' });

    // Assert
    expect(await store.read({ profile: 'Work', session: 's1' }, 'saved')).not.toContain('sk-secret-1234');
    expect(JSON.stringify(activity.mock.calls)).not.toContain('new-secret');
    expect(JSON.stringify(activity.mock.calls)).not.toContain('code');
  });

  it('refuses a saved-run read that outlives a profile switch or cancellation', async () => {
    // Arrange
    const { bind, readSaved, switchProfile, controller, store } = await scriptSetup();
    readSaved.mockImplementation(async () => {
      switchProfile();
      return 'return 1;';
    });

    // Act
    const switched = await failure(bind().saveScript({ name: 'switched', from: 'session:exec-1' }));
    readSaved.mockImplementation(async () => {
      controller.abort();
      return 'return 2;';
    });
    const cancelled = await failure(bind().saveScript({ name: 'cancelled', from: 'session:exec-2' }));

    // Assert
    expect(switched).toContain('profile changed');
    expect(cancelled).toContain('cancelled');
    expect(await store.list({ profile: 'Work', session: 's1' })).toEqual([]);
  });

  it('saves a redacted pending script without approval, visible only to its own session', async () => {
    // Arrange
    const { namespace, bind, bindAs, readSaved, store } = await scriptSetup({
      'exec-3': 'return fetch("x", { token: "sk-secret-1234" });',
    });
    await store.write({ profile: 'Work' }, 'fetcher', 'return "old";');
    await store.write({ profile: 'Work' }, 'shared', 'return 0;');

    // Act
    const saved = await bind().saveScript({ name: 'fetcher', from: 'session:exec-3' });

    // Assert
    expect(namespace.approval?.saveScript).toBeUndefined();
    expect(readSaved).toHaveBeenCalledExactlyOnceWith('exec-3');
    expect(saved).toMatchObject({ name: 'fetcher', specifier: 'profile/fetcher', status: 'pending' });
    expect(await store.read({ profile: 'Work', session: 's1' }, 'fetcher')).toBe(
      'return fetch("x", { token: "[redacted]" });',
    );
    expect(await store.read({ profile: 'Work' }, 'fetcher')).toBe('return "old";');
    expect((await bind().listScripts()).map(({ name, status }) => `${name}:${status}`)).toEqual([
      'fetcher:pending',
      'shared:permanent',
    ]);
    expect((await bindAs('s2').listScripts()).map(({ name, status }) => `${name}:${status}`)).toEqual([
      'fetcher:permanent',
      'shared:permanent',
    ]);
  });

  it('replaces its own pending copy by revision and refuses bad sources, subagents and an older code mode', async () => {
    // Arrange
    const { bind, setImportable, store } = await scriptSetup();
    const first = await bind().saveScript({ name: 'greet', code: 'return 1;' });

    // Act
    const replaced = await bind().saveScript({ name: 'greet', code: 'return 2;', expectedRevision: first.revision });
    const stale = await failure(
      bind().saveScript({ name: 'greet', code: 'return 3;', expectedRevision: first.revision }),
    );
    const exists = await failure(bind().saveScript({ name: 'greet', code: 'return 3;' }));
    const both = await failure(bind().saveScript({ name: 'x', code: 'x', from: 'session:exec-1' }));
    const outside = await failure(bind().saveScript({ name: 'x', from: '/etc/passwd' }));
    const missing = await failure(bind().saveScript({ name: 'x', from: 'session:exec-9' }));
    const empty = await failure(bind().saveScript({ name: 'x', code: '  ' }));
    const child = await failure(bind('child').saveScript({ name: 'x', code: 'return 1;' }));
    setImportable(false);
    const old = await failure(bind().listScripts());

    // Assert
    expect(await store.read({ profile: 'Work', session: 's1' }, 'greet')).toBe('return 2;');
    expect(replaced.revision).not.toBe(first.revision);
    expect(stale).toContain('changed');
    expect(exists).toContain('already exists');
    expect(both).toContain('either code or from');
    expect(outside).toContain('saved run of this session');
    expect(missing).toContain('no saved run exec-9');
    expect(empty).toContain('A script needs');
    expect(child).toContain('main agent');
    expect(old).toContain('Update po-codemode');
  });

  it('forgets only its own pending scripts, main agent only', async () => {
    // Arrange
    const { store, bind } = await scriptSetup();
    const permanent = await store.write({ profile: 'Work' }, 'kept', 'return 1;');
    const pending = await bind().saveScript({ name: 'greet', code: 'return 1;' });

    // Act
    const child = await failure(bind('child').forgetScript({ name: 'greet', expectedRevision: pending.revision }));
    const refused = await failure(bind().forgetScript({ name: 'kept', expectedRevision: permanent.revision }));
    await bind().forgetScript({ name: 'greet', expectedRevision: pending.revision });

    // Assert
    expect(child).toContain('main agent');
    expect(refused).toContain('removes permanent scripts');
    expect(await store.list({ profile: 'Work', session: 's1' })).toEqual([]);
    expect(await store.list({ profile: 'Work' })).toEqual([permanent]);
  });
});

/** A code-mode registry double; `strip` mimics a code mode that predates local-only folders. */
function scriptRegistry(strip: boolean) {
  const entries = new Set<{ domain: string; directory: string; localOnly?: boolean }>();
  return {
    entries,
    registry: {
      registerScripts: (_source: string, entry: { domain: string; directory: string; localOnly?: boolean }) => {
        const owned = strip ? { domain: entry.domain, directory: entry.directory } : { ...entry };
        entries.add(owned);
        return { dispose: () => void entries.delete(owned) };
      },
      listScripts: () => [...entries],
    } as unknown as Parameters<typeof registerProfileScripts>[0],
  };
}

describe('registerProfileScripts', () => {
  it('withdraws the new registration when listing throws', () => {
    // Arrange
    const { registry, entries } = scriptRegistry(false);
    vi.spyOn(registry, 'listScripts').mockImplementation(() => {
      throw new Error('listing failed');
    });

    // Act
    const register = () => registerProfileScripts(registry, 'src', '/home/scripts/work');

    // Assert
    expect(register).toThrow('listing failed');
    expect(entries.size).toBe(0);
  });

  it('registers a local-only folder, and withdraws it at once from a code mode that drops the flag', () => {
    // Arrange
    const current = scriptRegistry(false);
    const old = scriptRegistry(true);

    // Act
    const registration = registerProfileScripts(current.registry, 'src', '/home/scripts/work');
    const refused = registerProfileScripts(old.registry, 'src', '/home/scripts/work');

    // Assert
    expect([...current.entries]).toEqual([{ domain: 'profile', directory: '/home/scripts/work', localOnly: true }]);
    registration?.dispose();
    expect(current.entries.size).toBe(0);
    expect(refused).toBeUndefined();
    expect(old.entries.size).toBe(0);
  });

  it('refuses a code mode that preserves local-only but drops the storage boundary', () => {
    const { registry, entries } = scriptRegistry(false);
    const register = registry.registerScripts.bind(registry);
    vi.spyOn(registry, 'registerScripts').mockImplementation((source, { domain, directory, localOnly }) =>
      register(source, { domain, directory, localOnly }),
    );

    expect(registerProfileScripts(registry, 'src', '/home/scripts', true)).toBeUndefined();
    expect(entries.size).toBe(0);
  });
});

describe('readSavedRun', () => {
  it('reads a saved run, says when there is none, and refuses one too long to keep', async () => {
    // Arrange
    const directory = await fs.mkdtemp(path.join(os.tmpdir(), 'po-profile-runs-'));
    roots.push(directory);
    await fs.mkdir(path.join(directory, 'codemode'));
    await fs.writeFile(path.join(directory, 'codemode', 'exec-1.ts'), 'return 1;');
    await fs.writeFile(path.join(directory, 'codemode', 'exec-2.ts'), 'x'.repeat(40 * 1024));
    const disk = diskFileSystem();

    // Act
    const found = await readSavedRun(testPath, disk, directory, 'exec-1', BACKGROUND_CONTEXT);
    const missing = await readSavedRun(testPath, disk, directory, 'exec-9', BACKGROUND_CONTEXT);
    const large = await failure(readSavedRun(testPath, disk, directory, 'exec-2', BACKGROUND_CONTEXT));

    // Assert
    expect(found).toBe('return 1;');
    expect(missing).toBeUndefined();
    expect(large).toContain('too long');
  });
});
