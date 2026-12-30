import fs from 'node:fs';
import path from 'node:path';

import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { describe, expect, it, vi } from 'vitest';

import { PROFILE_ADMIN_SERVICE } from '../../../src/constants/profileManagement';
import { ProfileAdminError } from '../../../src/dataTypes/profileAdminErrors';
import route from '../../../src/extensions/(backend)/api/profile/route.server';
import { createProfileActivity } from '../../../src/services/profileActivity';
import { createProfileAdmin } from '../../../src/services/profileAdmin';
import { createProfileScriptStore } from '../../../src/services/profileScriptStore';
import type { ProfileSource } from '../../../src/services/profileSources/type';
import { buildHostLevelRoute, testHost, TestScope } from '../../support/routeHarness';
import { setup } from './profileAdminTestSupport';
import { fixture as memoryFixture } from './profileMemoryTestSupport';

const testPath = createNodePlatform().path;

const call = { signal: new AbortController().signal };

/** A source that keeps a raw playbook remotely and adds generated guidance when it builds the catalog. */
function playbookSource(names: string[]) {
  let stored = { text: 'Raw routine.', revision: 'r1' };
  let count = 1;
  const writePlaybook = vi.fn<NonNullable<ProfileSource['writePlaybook']>>(
    async (_name, { text, expectedRevision }) => {
      if (expectedRevision !== stored.revision) return undefined;
      stored = { text, revision: `r${++count}` };
      return stored;
    },
  );
  const source: ProfileSource = {
    list: () =>
      names.map((name) => ({
        name,
        source: `test:${name}`,
        files: { 'SOUL.md': 'Deal maker.', 'AGENTS.md': `${stored.text}\n\nGenerated sign-in guidance.` },
      })),
    readPlaybook: async () => stored,
    writePlaybook,
  };
  return { source, writePlaybook, stored: () => stored };
}

describe('profile admin', () => {
  it('serialises an HTTP edit and a service edit on one revision: exactly one saves', async () => {
    const { admin, files } = setup();
    const context = new TestScope('host');
    context.provide(PROFILE_ADMIN_SERVICE, admin);
    const api = await buildHostLevelRoute(route, {
      scope: context,
      fs: files,
      host: testHost('host', { environment: {} }),
      signal: call.signal,
    });
    const handler = api.start({ scope: 'host' } as PoApiContext);

    const { revisions } = await admin.host.read('rhea', call);
    const edit = (text: string) => ({ section: 'persona' as const, revision: revisions.persona!, values: { text } });
    const [http, service] = await Promise.allSettled([
      handler.fetch(
        new Request('http://localhost/management/profile?name=rhea', {
          method: 'PUT',
          body: JSON.stringify(edit('From the page.')),
        }),
      ),
      admin.host.edit('rhea', [edit('From the agent.')], call),
    ]);
    const httpStatus = http.status === 'fulfilled' ? http.value.status : 0;
    const serviceSaved = service.status === 'fulfilled';
    expect([httpStatus === 200, serviceSaved].filter(Boolean)).toHaveLength(1);
    if (!serviceSaved) expect((service.reason as ProfileAdminError).status).toBe(409);
    else expect(httpStatus).toBe(409);
  });

  it('refuses a delete whose reviewed revisions moved, and logs writes without their text', async () => {
    const { store } = await memoryFixture();
    const { admin, log } = setup(store);
    const { revisions } = await admin.host.read('rhea', call);
    await admin.host.edit(
      'rhea',
      [{ section: 'persona', revision: revisions.persona!, values: { text: 'Secret plan.' } }],
      call,
    );
    await expect(admin.host.delete('rhea', { ...call, expectedRevisions: revisions })).rejects.toMatchObject({
      status: 409,
      message: 'Profile changed since it was reviewed.',
    });
    expect(JSON.stringify(log)).not.toContain('Secret plan.');
    expect(log).toEqual([
      { operation: 'edit', source: 'host', profile: 'rhea', outcome: 'ok' },
      { operation: 'delete', source: 'host', profile: 'rhea', outcome: 409 },
    ]);
    await store.close();
  });

  it('deletes without memory while retaining default, active-session and unavailable-activity refusals', async () => {
    const { admin, home } = setup();
    const activity = createProfileActivity();
    const scoped = createProfileAdmin({ ...admin.dependencies, activity: () => activity });
    activity.set({ sessionId: 'open-chat' }, 'rhea');
    await expect(scoped.host.delete('rhea', call)).rejects.toMatchObject({ status: 409 });
    activity.remove('open-chat');
    const catalog = await scoped.host.list(call);
    await scoped.host.setDefault({ profile: 'rhea', revision: catalog.defaultRevision! }, call);
    await expect(scoped.host.delete('rhea', call)).rejects.toMatchObject({ status: 409 });
    const withDefault = await scoped.host.list(call);
    await scoped.host.setDefault({ profile: null, revision: withDefault.defaultRevision! }, call);
    const unavailable = createProfileAdmin({ ...admin.dependencies, activity: () => undefined });
    await expect(unavailable.host.delete('rhea', call)).rejects.toMatchObject({ status: 503 });
    await scoped.host.delete('rhea', call);
    expect(fs.existsSync(path.join(home, '.po', 'agents', 'rhea'))).toBe(false);
  });

  it('writes only wake through wakeDefaults and refuses a stale revision', async () => {
    const { admin } = setup();
    const { revisions } = await admin.host.read('rhea', call);
    await admin.host.edit(
      'rhea',
      [
        {
          section: 'settings',
          revision: revisions.settings!,
          values: { domains: ['design'], timezone: 'Australia/Sydney' },
        },
      ],
      call,
    );
    const before = await admin.wakeDefaults.read('rhea', call);
    expect(before).toMatchObject({ readOnly: false });
    expect(before.wake).toBeUndefined();

    const { revision } = await admin.wakeDefaults.write(
      'rhea',
      { wake: { period: '6h' }, expectedRevision: before.revision! },
      call,
    );

    const detail = await admin.host.read('rhea', call);
    expect(detail).toMatchObject({
      domains: ['design'],
      timezone: 'Australia/Sydney',
      wake: { period: '6h', periodMs: 21_600_000 },
    });
    expect(detail.revisions.settings).toBe(revision);
    await expect(
      admin.wakeDefaults.write('rhea', { wake: null, expectedRevision: before.revision! }, call),
    ).rejects.toMatchObject({ status: 409 });
    expect((await admin.wakeDefaults.read('rhea', call)).wake?.period).toBe('6h');
  });
  it('writes nothing for a call cancelled while it waited in the queue', async () => {
    const { admin, home } = setup();
    let open!: () => void;
    const gate = new Promise<void>((resolve) => (open = resolve));
    const held = admin.write(() => gate);
    const cancel = new AbortController();
    const create = admin.host.create({ alias: 'late', persona: 'Late.' } as never, { signal: cancel.signal });
    cancel.abort();
    open();
    await held;
    await expect(create).rejects.toThrow();
    expect(fs.existsSync(path.join(home, '.po', 'agents', 'late'))).toBe(false);
  });

  it('lets a plugin write memory of its own or personal profiles only', async () => {
    const { store } = await memoryFixture();
    try {
      const { admin } = setup(store);
      const note = { title: 'Tone', body: 'Short replies.' };
      await expect(admin.forSource('mail').writeMemory('inbox', note, call)).resolves.toMatchObject({ title: 'Tone' });
      await expect(admin.forSource('mail').writeMemory('rhea', note, call)).resolves.toMatchObject({ title: 'Tone' });
      await expect(admin.forSource('other').writeMemory('inbox', note, call)).rejects.toMatchObject({ status: 403 });
      expect(() => admin.forSource('host')).toThrow(ProfileAdminError);
    } finally {
      await store.close();
    }
  });

  it('reads and saves only the raw playbook through its own source, and refuses a stale revision', async () => {
    const { admin, sources, log } = setup();
    const crm = playbookSource(['deal']);
    sources.register('crm', crm.source);
    const client = admin.forSource('crm');

    const read = await client.readPlaybook('deal', call);
    expect(read).toEqual({ text: 'Raw routine.', revision: 'r1' });
    await expect(client.writePlaybook('deal', { text: 'New routine.', expectedRevision: 'r1' }, call)).resolves.toEqual(
      {
        revision: 'r2',
      },
    );
    await expect(
      client.writePlaybook('deal', { text: 'Lost update.', expectedRevision: 'r1' }, call),
    ).rejects.toMatchObject({ status: 409 });
    expect(crm.stored()).toEqual({ text: 'New routine.', revision: 'r2' });
    expect(JSON.stringify(log)).not.toContain('routine');
    // The person, through the host client, may change a plugin profile's playbook too.
    await expect(
      admin.host.writePlaybook('deal', { text: 'Host edit.', expectedRevision: 'r2' }, call),
    ).resolves.toEqual({
      revision: 'r3',
    });
  });

  it('refuses another source, a source without hooks, and a file profile that shadows a sourced name', async () => {
    const { admin, sources } = setup();
    const crm = playbookSource(['deal', 'rhea']);
    sources.register('crm', crm.source);
    const edit = { text: 'x', expectedRevision: 'r1' };

    await expect(admin.forSource('mail').writePlaybook('deal', edit, call)).rejects.toMatchObject({ status: 403 });
    // mail's inbox has no playbook hooks, so its playbook stays read-only.
    await expect(admin.host.readPlaybook('inbox', call)).rejects.toMatchObject({ status: 403 });
    // Personal rhea wins over crm's rhea: never write the hidden source profile.
    await expect(admin.forSource('crm').writePlaybook('rhea', edit, call)).rejects.toMatchObject({ status: 409 });
    expect(crm.writePlaybook).not.toHaveBeenCalled();
  });
});

it('keeps script administration owner-only, revision-fenced and in the host write queue without logging code', async () => {
  const f = setup();
  const scripts = createProfileScriptStore({
    path: testPath,
    fs: f.files,
    directory: path.join(f.home, 'profile-scripts'),
    context: f.admin.dependencies.context,
  });
  const admin = createProfileAdmin({ ...f.admin.dependencies, scripts: () => scripts });
  const place = { profile: 'rhea', session: 'closed-session' };
  const code = 'throw new Error("Never execute reviewed source");';
  const pending = await scripts.write(place, 'routine', code);
  const input = {
    script: pending.name,
    session: place.session,
    pendingRevision: pending.revision,
    permanentRevision: null,
  };
  const plugin = admin.forSource('mail');
  for (const attempt of [
    () => plugin.listScripts('inbox', call),
    () => plugin.readScript('inbox', 'routine', place.session, call),
    () => plugin.promoteScript('inbox', input, call),
    () => plugin.removeScript('inbox', { script: 'routine', session: place.session, revision: pending.revision }, call),
  ])
    await expect(attempt()).rejects.toMatchObject({ status: 403 });
  expect(await admin.host.listScripts('rhea', call)).toEqual({
    permanent: [],
    pending: [{ ...pending, session: place.session }],
  });
  expect(await admin.host.readScript('rhea', 'routine', place.session, call)).toEqual({
    ...pending,
    session: place.session,
    code,
  });
  let release!: () => void;
  const held = admin.write(
    () =>
      new Promise<void>((resolve) => {
        release = resolve;
      }),
  );
  await Promise.resolve();
  const promotion = admin.host.promoteScript('rhea', input, call);
  expect(await scripts.read({ profile: 'rhea' }, 'routine')).toBeUndefined();
  release();
  await held;
  await expect(promotion).resolves.toEqual({ ...pending, pendingRemoved: true });
  await expect(
    admin.host.removeScript('rhea', { script: 'routine', revision: '0'.repeat(64) }, call),
  ).rejects.toMatchObject({
    status: 409,
  });
  expect(await scripts.read({ profile: 'rhea' }, 'routine')).toBe(code);
  await admin.host.removeScript('rhea', { script: 'routine', revision: pending.revision }, call);
  expect(await scripts.read({ profile: 'rhea' }, 'routine')).toBeUndefined();
  expect(JSON.stringify(f.log)).not.toContain(code);
});
