import { PO_CODEMODE_SERVICE, type PoCodemodeNamespace, type PoCodemodeService } from '@agimon-ai/po-core/codemode';
import { describe, expect, it, vi } from 'vitest';

import { PROFILE_MEMORY_STORE_SERVICE } from '../../../src/constants/profileMemory';
import { createPersonProfile, PERSON_PROFILE_SERVICE } from '../../../src/services/personProfile';
import { createProfileMemoryNamespace } from '../../../src/services/profileMemoryNamespace';
import { PROFILE_MEMORY_POLICY_CONTRACT } from '../../../src/services/profileMemoryStore';
import type { ProfileRuntime } from '../../../src/services/profileRuntime/type';
import { mountSessionRoot, testHost, TestScope } from '../../support/routeHarness';
import { fixture } from './profileMemoryTestSupport';

vi.mock('@agimon-ai/po-config/profiles', async (importOriginal) => ({
  ...(await importOriginal<typeof import('@agimon-ai/po-config/profiles')>()),
  discoverProfilesAsync: async () => ({
    profiles: [],
    management: () => {
      throw new Error('Management metadata unavailable');
    },
  }),
}));

interface Memory {
  search(input: unknown): Promise<unknown[]>;
  list(input?: unknown): Promise<{ entries: unknown[] }>;
  read(input: unknown): Promise<{ body: string } | null>;
  write(input: unknown): Promise<{ id: string; revision: number }>;
  forget(input: unknown): Promise<unknown>;
}

async function setup(initial: { profileName?: string; generation: number } = { profileName: 'Work', generation: 1 }) {
  const { store } = await fixture();
  let selection = initial;
  const runtime = { readSelection: () => ({ ...selection, signal: new AbortController().signal }) } as ProfileRuntime;
  const namespace = createProfileMemoryNamespace({ store, runtime, sessionId: 's1', assertAvailable: () => {} });
  const bind = (sessionId = 's1', signal = new AbortController().signal) =>
    namespace.bind({ sessionId, signal, onDispose: () => {} }) as unknown as Memory;
  return { store, runtime, bind, select: (next: typeof selection) => (selection = next) };
}

describe('profileMemoryNamespace', () => {
  it('writes, searches and forgets under the selected profile only', async () => {
    // Arrange
    const { bind, select } = await setup();
    const memory = bind();

    // Act
    const written = await memory.write({ title: 'Tone', body: 'prefers terse replies' });
    select({ profileName: 'Home', generation: 2 });

    // Assert
    expect(await memory.search({ query: 'terse' })).toEqual([]);
    expect(await memory.read({ id: written.id })).toBeNull();
    select({ profileName: 'Work', generation: 3 });
    expect(await memory.search({ query: 'terse' })).toHaveLength(1);
    await expect(memory.forget({ id: written.id })).rejects.toThrow('expectedRevision');
    await memory.forget({ id: written.id, expectedRevision: written.revision });
    expect((await memory.list()).entries).toEqual([]);
  });

  it('refuses every call without a selected profile', async () => {
    // Arrange
    const memory = (await setup({ generation: 1 })).bind();

    // Act / Assert
    await expect(memory.search({ query: 'x' })).rejects.toThrow('No profile is selected');
    await expect(memory.write({ title: 't', body: 'b' })).rejects.toThrow('No profile is selected');
    await expect(memory.list()).rejects.toThrow('No profile is selected');
  });

  it('refuses a result that outlived a profile switch', async () => {
    // Arrange
    const { store, runtime, select } = await setup();
    const racing = {
      ...store,
      search: async (...args: Parameters<typeof store.search>) => {
        const hits = await store.search(...args);
        select({ profileName: 'Home', generation: 2 });
        return hits;
      },
    };
    const memory = createProfileMemoryNamespace({
      store: racing,
      runtime,
      sessionId: 's1',
      assertAvailable: () => {},
    }).bind({ sessionId: 's1', signal: new AbortController().signal, onDispose: () => {} }) as unknown as Memory;

    // Act / Assert
    await expect(memory.search({ query: 'x' })).rejects.toThrow('changed during');
  });

  it('records each write and forget once, failures included, and never records reads', async () => {
    // Arrange
    const { store, runtime } = await setup();
    const record = vi.fn();
    const memory = createProfileMemoryNamespace({ store, runtime, sessionId: 's1', assertAvailable: () => {} }).bind({
      sessionId: 's1',
      signal: new AbortController().signal,
      onDispose: () => {},
      record,
    }) as unknown as Memory;

    // Act
    const written = await memory.write({ title: 'Tone', body: 'terse' });
    await memory.search({ query: 'terse' });
    await expect(memory.forget({ id: written.id })).rejects.toThrow('expectedRevision');
    await memory.forget({ id: written.id, expectedRevision: written.revision });

    // Assert
    expect(record.mock.calls.map(([call]) => [call.name, call.tool, call.ok])).toEqual([
      ['memory.write', 'memory.write', true],
      ['memory.forget', 'memory.forget', false],
      ['memory.forget', 'memory.forget', true],
    ]);
    expect(record.mock.calls[0]![0]).toMatchObject({
      args: { title: 'Tone', body: 'terse' },
      result: { details: { id: written.id } },
    });
    expect(record.mock.calls[1]![0]).toMatchObject({ error: expect.stringContaining('expectedRevision') });
  });

  it('requires an explicit trusted short ID and isolates user memory without a persona', async () => {
    const { store, runtime, select } = await setup({ generation: 1 });
    const person = (await store.ensurePerson('owner', 'a'.repeat(64))).id;
    let trusted = true;
    const memory = createProfileMemoryNamespace({
      store,
      runtime,
      sessionId: 's1',
      assertAvailable: () => {},
      isTrustedPerson: async (id) => trusted && id === person,
    }).bind({ sessionId: 's1', signal: new AbortController().signal, onDispose: () => {} }) as unknown as Memory;
    const scope = { scope: 'user', person };
    const entry = await memory.write({ ...scope, title: 'Tone', body: 'terse' });
    expect(await memory.search({ ...scope, query: 'terse' })).toHaveLength(1);
    expect(await memory.read({ ...scope, id: entry.id })).toMatchObject({ body: 'terse', origin: 'manual' });
    expect((await memory.list(scope)).entries).toHaveLength(1);
    select({ profileName: person, generation: 2 });
    expect((await memory.list()).entries).toEqual([]);
    for (const bad of [undefined, 'u-abc', 'u-' + 'b'.repeat(12)]) {
      await expect(memory.list({ scope: 'user', person: bad })).rejects.toThrow('participant is unavailable');
    }
    trusted = false;
    await expect(memory.read({ ...scope, id: entry.id })).rejects.toThrow('participant is unavailable');
    trusted = true;
    await memory.forget({ ...scope, id: entry.id, expectedRevision: entry.revision });
    expect((await memory.list(scope)).entries).toEqual([]);
    await expect(memory.list({ scope: 'global' })).rejects.toThrow('Invalid memory scope');
    await expect(memory.list({ person })).rejects.toThrow('requires user scope');
  });

  it('keeps persona scope working without a person service and refuses unconfigured user access', async () => {
    const memory = (await setup()).bind();
    await memory.write({ scope: 'persona', title: 'Tone', body: 'terse' });
    expect((await memory.list()).entries).toHaveLength(1);
    await expect(memory.list({ scope: 'user', person: 'u-0123456789ab' })).rejects.toThrow(
      'participant is unavailable',
    );
  });

  it('redacts known persona values in manual user writes and their activity, not persona writes', async () => {
    const { store, runtime } = await setup();
    const person = 'u-0123456789ab';
    const record = vi.fn();
    const selection = runtime.readSelection();
    runtime.readSelection = () => ({ ...selection, env: { TOKEN: 'sensitive-token' } });
    const memory = createProfileMemoryNamespace({
      store,
      runtime,
      sessionId: 's1',
      assertAvailable: () => {},
      isTrustedPerson: async (id) => id === person,
    }).bind({
      sessionId: 's1',
      signal: new AbortController().signal,
      onDispose: () => {},
      record,
    }) as unknown as Memory;
    const scope = { scope: 'user', person };
    const entry = await memory.write({ ...scope, title: 'sensitive-token', body: 'uses sensitive-token' });
    expect(await memory.read({ ...scope, id: entry.id })).toMatchObject({
      title: '[redacted]',
      body: 'uses [redacted]',
    });
    expect(JSON.stringify(record.mock.calls)).not.toContain('sensitive-token');
    const persona = await memory.write({ title: 'sensitive-token', body: 'unchanged sensitive-token' });
    expect(await memory.read({ id: persona.id })).toMatchObject({ body: 'unchanged sensitive-token' });
  });

  it('checks live trust after reads and cancellation after trust lookup', async () => {
    const { store, runtime } = await setup();
    const controller = new AbortController();
    let checks = 0;
    const memory = createProfileMemoryNamespace({
      store,
      runtime,
      sessionId: 's1',
      assertAvailable: () => {},
      isTrustedPerson: async () => ++checks === 1,
    }).bind({ sessionId: 's1', signal: controller.signal, onDispose: () => {} }) as unknown as Memory;
    await expect(memory.list({ scope: 'user', person: 'u-0123456789ab' })).rejects.toThrow(
      'participant is unavailable',
    );
    const cancelled = createProfileMemoryNamespace({
      store,
      runtime,
      sessionId: 's1',
      assertAvailable: () => {},
      isTrustedPerson: async () => {
        controller.abort();
        return true;
      },
    }).bind({ sessionId: 's1', signal: controller.signal, onDispose: () => {} }) as unknown as Memory;
    await expect(cancelled.list({ scope: 'user', person: 'u-0123456789ab' })).rejects.toThrow('cancelled');
  });

  it('does not register a memory namespace when the host disables it, even if a store is present', async () => {
    const { store } = await fixture();
    const context = new TestScope('session');
    context.provide(PROFILE_MEMORY_POLICY_CONTRACT, { enabled: false });
    context.provide(PROFILE_MEMORY_STORE_SERVICE, store);
    const register = vi.fn((_source: string, _namespace: { name: string }) => ({ dispose() {} }));
    context.provide(PO_CODEMODE_SERVICE, { register } as unknown as PoCodemodeService);
    const mounted = await mountSessionRoot({
      agent: {
        context: { environment: { HOME: '/home' }, repoRoot: '/repo', sessionId: 's1', selection: { state: {} } },
        registerInitialSelectionResolver: () => () => {},
        subscribeSelection: () => () => {},
      },
      host: testHost('session', { homeDirectory: '/home', sessionId: 's1' }),
      scope: context,
      fs: {} as never,
    });
    // Only Help-gated profileAdmin registers (once, with a declarative `when`); memory stays absent.
    expect(register.mock.calls.map(([, namespace]) => namespace.name)).not.toContain('memory');
    await mounted.dispose();
    await store.close();
  });

  it.each([undefined, { issuer: 'trusted-host', subject: 'starter' }])(
    'authorizes the trusted starter and committed authors in the same thread (%j)',
    async (startedBy) => {
      const { store } = await fixture();
      const people = createPersonProfile({ store });
      const person = await people.read(startedBy);
      const outsider = await people.read({ issuer: 'trusted-host', subject: 'outsider' });
      const participant = await people.read({ issuer: 'trusted-host', subject: 'participant' });
      const entries = [
        { type: 'message', humanAuthor: { version: 1, sessionId: 'fork-parent', profileId: outsider.id } },
        { type: 'message', message: { details: { sender: { kind: 'human', id: outsider.id } } } },
        { type: 'message', humanAuthor: { version: 1, sessionId: 's1', profileId: participant.id } },
      ];
      const context = new TestScope('session');
      context.provide(PROFILE_MEMORY_STORE_SERVICE, store);
      let registered: PoCodemodeNamespace | undefined;
      context.provide(PO_CODEMODE_SERVICE, {
        register: (source: string, namespace: PoCodemodeNamespace) => {
          // The real registry exposes namespaces only when their exact package name is active.
          if (source === '@agimon-ai/po-profile' && namespace.name === 'memory') registered = namespace;
          return { dispose() {} };
        },
      } as PoCodemodeService);
      const mounted = await mountSessionRoot({
        agent: {
          context: {
            environment: { HOME: '/home' },
            repoRoot: '/repo',
            sessionId: 's1',
            // Outside Help mode: the profile admin namespace registers with a Help `when` the registry keeps off.
            selection: { state: {} },
            session: {
              async *entriesNewestFirst() {
                yield* entries;
              },
            },
          },
          registerInitialSelectionResolver: () => () => {},
          subscribeSelection: () => () => {},
        },
        host: testHost('session', { workspaceId: 'workspace', homeDirectory: '/home', sessionId: 's1', startedBy }),
        scope: context,
        fs: {} as never,
      });
      const memory = registered!.bind({
        sessionId: 's1',
        signal: new AbortController().signal,
        onDispose() {},
      }) as unknown as Memory;
      const scope = { scope: 'user', person: person.id };
      // No person service is installed yet. Persona behavior still reports its own missing selection.
      await expect(memory.list()).rejects.toThrow('No profile is selected');
      await expect(memory.list(scope)).rejects.toThrow('participant is unavailable');
      context.provide(PERSON_PROFILE_SERVICE, people);
      await memory.write({ ...scope, title: 'Tone', body: 'terse' });
      expect((await memory.list(scope)).entries).toHaveLength(1);
      const shared = { scope: 'user', person: participant.id };
      await memory.write({ ...shared, title: 'Format', body: 'Use examples' });
      expect((await memory.list(shared)).entries).toHaveLength(1);
      await expect(memory.list({ scope: 'user', person: outsider.id })).rejects.toThrow('participant is unavailable');
      context.provide(PERSON_PROFILE_SERVICE);
      await expect(memory.list(scope)).rejects.toThrow('participant is unavailable');
      await mounted.dispose();
    },
  );

  it('refuses another session, cancelled runs and malformed input', async () => {
    // Arrange
    const { bind } = await setup();
    const controller = new AbortController();
    controller.abort();

    // Act / Assert
    expect(() => bind('other')).toThrow('another session');
    await expect(bind('s1', controller.signal).search({ query: 'x' })).rejects.toThrow('cancelled');
    await expect(bind().search('x')).rejects.toThrow('object');
    await expect(bind().search({ query: 5 })).rejects.toThrow('string');
    await expect(bind().search({ query: 'x', limit: 1.5 })).rejects.toThrow('integer');
  });

  it('exposes only pure read members to fork-readonly and cancels after dispose', async () => {
    const { store, runtime } = await setup();
    const saved = await store.write('Work', { title: 'Note', body: 'Readonly test' });
    const namespace = createProfileMemoryNamespace({ store, runtime, sessionId: 's1', assertAvailable: () => {} });
    let dispose: (() => void) | undefined;
    const bound = namespace.bind({
      sessionId: 's1',
      caller: 'fork-readonly',
      signal: new AbortController().signal,
      onDispose(fn: () => void | Promise<void>) {
        dispose = () => {
          void fn();
        };
      },
    } as unknown as Parameters<PoCodemodeNamespace['bind']>[0]) as Record<string, unknown>;

    expect(Object.keys(bound).sort()).toEqual(['list', 'listScripts', 'listSkills', 'read', 'search']);
    expect(bound.write).toBeUndefined();
    expect(bound.forget).toBeUndefined();
    expect(bound.saveSkill).toBeUndefined();
    expect(bound.forgetSkill).toBeUndefined();
    expect(bound.saveScript).toBeUndefined();
    expect(bound.forgetScript).toBeUndefined();
    expect(await (bound.read as Memory['read'])({ id: saved.id })).toMatchObject({ body: 'Readonly test' });
    expect((await (bound.list as Memory['list'])()).entries).toHaveLength(1);
    expect(await (bound.search as Memory['search'])({ query: 'Readonly' })).toHaveLength(1);

    dispose?.();
    await expect((bound.read as Memory['read'])({ id: saved.id })).rejects.toThrow('cancelled');
  });
});
