import fs from 'node:fs';
import path from 'node:path';

import { loadProfileManagementCatalogAsync } from '@agimon-ai/po-config/profiles';
import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import { translateMessage } from '@agimon-ai/po-core/locale';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { afterEach, expect, it, vi } from 'vitest';

import { createProfileAdmin } from '../../../src/services/profileAdmin';
import {
  createProfileAdminNamespace,
  createProfileObjectivesNamespace,
  registerProfileAdmin,
} from '../../../src/services/profileAdminNamespace';
import { editManagementBatchResponse } from '../../../src/services/profileManagement';
import { createProfileScriptStore } from '../../../src/services/profileScriptStore';
import { createProfileSources, loadSourceObjectives } from '../../../src/services/profileSources';
import type { ManagementProfileDetail } from '../../../src/types/profileManagement';
import { setup } from './profileAdminTestSupport';
import { fixture as memoryFixture } from './profileMemoryTestSupport';

const testPath = createNodePlatform().path;

const stores: { close(): Promise<void> }[] = [];
afterEach(async () => {
  for (const store of stores.splice(0)) await store.close();
});

async function fixture(help = false) {
  const { store } = await memoryFixture();
  stores.push(store);
  const base = setup(store);
  const { home, sources } = base;
  const scripts = createProfileScriptStore({
    path: testPath,
    fs: base.files,
    directory: path.join(home, 'profile-scripts'),
    context: base.admin.dependencies.context,
  });
  const admin = createProfileAdmin({ ...base.admin.dependencies, scripts: () => scripts });
  const selection = { state: { mode: help ? ['help'] : [] } };
  const listeners = new Set<(value: { state: { mode: string[] } }) => void>();
  const agent = {
    context: { selection },
    assertActive: vi.fn(),
    subscribeSelection: (listener: (value: { state: { mode: string[] } }) => void) => {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  } as unknown as PoHeadlessHostService;
  const root = path.join(home, 'workspace');
  const workspaceInput = async (signal: AbortSignal) => {
    const { fs, context } = admin.dependencies;
    return {
      path: testPath,
      fs,
      context,
      invocation: admin.dependencies.invocation,
      signal,
      scope: { workspaceId: 'workspace' },
      sources: undefined,
      repositoryRoutineRoot: root,
      managed: await loadProfileManagementCatalogAsync(fs, root, context, home, {}, testPath),
    };
  };
  const options = { sessionId: 'session', agent, admin: () => admin, workspaceInput };
  const namespace = createProfileAdminNamespace(options);
  const bind = (run: Record<string, unknown> = {}) =>
    namespace.bind({
      sessionId: 'session',
      caller: 'main',
      signal: new AbortController().signal,
      onDispose: () => undefined,
      ...run,
    } as unknown as Parameters<PoCodemodeNamespace['bind']>[0]) as Record<
      string,
      (...args: unknown[]) => Promise<unknown>
    >;
  /** What core does: resolve, describe, then replay the resolved list once the owner approves. */
  const approve = async (member: string, ...args: unknown[]) => {
    const policy = namespace.approval![member]!;
    const resolved = [...((await policy.resolve!(args)) as unknown[])];
    const card = await policy.describe(resolved[0], { arguments: resolved } as never);
    return { resolved, card, replay: () => bind({ approvedCall: { approvalId: 'a' } })[member]!(...resolved) };
  };
  return { admin, home, sources, scripts, agent, options, selection, listeners, namespace, bind, approve };
}

it('does not fall back to host profiles for an empty workspace catalog', async () => {
  const f = await fixture();
  const input = await f.options.workspaceInput(new AbortController().signal);
  const namespace = createProfileAdminNamespace({
    ...f.options,
    workspaceInput: async () => ({ ...input, managed: { ...input.managed, profiles: [] } }),
  });
  const bound = namespace.bind({
    sessionId: 'session',
    caller: 'main',
    signal: new AbortController().signal,
    onDispose: () => undefined,
  } as unknown as Parameters<PoCodemodeNamespace['bind']>[0]) as Record<string, () => Promise<unknown>>;
  await expect(bound.list!()).resolves.toMatchObject({ profiles: [] });
});

it('reads for the main assistant and refuses other callers, sessions and unapproved writes', async () => {
  const f = await fixture();
  const catalog = (await f.bind().list()) as { profiles: { name: string }[] };
  expect(catalog.profiles.map(({ name }) => name)).toContain('rhea');
  await expect(f.bind({ caller: 'child' }).list()).rejects.toThrow('main agent');
  expect(() => f.bind({ sessionId: 'other' })).toThrow('another session');
  await expect(f.bind().setDefault({ profile: 'rhea', revision: 'absent' })).rejects.toThrow(
    'after the owner approves',
  );
  const policy = f.namespace.approval!.delete!;
  expect(policy).toMatchObject({ requirement: 'human', ownerOnly: true });
});

it('supports reads and approval requests in normal mode', async () => {
  const f = await fixture(false);
  await expect(f.bind().list()).resolves.toBeDefined();
  await expect(f.namespace.approval!.delete!.resolve!(['rhea'])).resolves.toBeDefined();

  const register = vi.fn((_namespace: { when?: unknown; access?: unknown }) => ({ dispose: vi.fn() }));
  const stop = registerProfileAdmin(f.options, register);
  expect(register).toHaveBeenCalledOnce();
  expect(register.mock.calls[0]![0]).toMatchObject({ access: { caller: 'main' } });
  expect(f.namespace.when).toBeUndefined();
  for (const listener of f.listeners) listener({ state: { mode: ['help'] } });
  for (const listener of f.listeners) listener({ state: { mode: [] } });
  expect(register).toHaveBeenCalledOnce();
  const registration = register.mock.results[0]!.value as { dispose: ReturnType<typeof vi.fn> };
  stop();
  expect(registration.dispose).toHaveBeenCalledOnce();
});

it('creates only, never refreshing an existing profile, and shows the exact text', async () => {
  const f = await fixture();
  const request = await f.approve('create', {
    alias: 'nova',
    displayName: 'Nova',
    preset: 'focused',
    playbook: 'Check the inbox each morning.',
  });
  expect(request.resolved[0]).toMatchObject({ createOnly: true });
  expect(request.card).toMatchObject({ source: 'Profiles', title: 'New profile: Nova' });
  expect(request.card.content).toContain('Check the inbox each morning.');
  await expect(request.replay()).resolves.toEqual({ name: 'nova' });
  await expect(request.replay()).rejects.toMatchObject({ status: 409 });
});

it('refuses a reviewed delete once the profile changed after the review', async () => {
  const f = await fixture();
  const request = await f.approve('delete', 'listed');
  expect(request.card.title).toBe('Delete profile: listed');
  const { revisions } = await f.admin.host.read('listed', { signal: new AbortController().signal });
  await f.admin.host.edit(
    'listed',
    [{ section: 'persona', revision: revisions.persona!, values: { text: 'Changed meanwhile.' } }],
    { signal: new AbortController().signal },
  );
  await expect(request.replay()).rejects.toMatchObject({ status: 409 });
  expect(fs.existsSync(path.join(f.home, '.po', 'agents', 'listed'))).toBe(true);

  const fresh = await f.approve('delete', 'listed');
  await expect(fresh.replay()).resolves.toBeUndefined();
  expect(fs.existsSync(path.join(f.home, '.po', 'agents', 'listed'))).toBe(false);
});

it('refuses a forged review marker and a memory edit without its revision', async () => {
  const f = await fixture();
  await expect(
    f.namespace.approval!.delete!.resolve!(['rhea', { profileReview: { name: 'rhea', revisions: {} } }]),
  ).rejects.toThrow('reserved');
  await expect(f.bind({ approvedCall: { approvalId: 'a' } }).delete('rhea')).rejects.toThrow('review details');
  await expect(
    f.namespace.approval!.writeMemory!.resolve!(['rhea', { title: 'Tone', body: 'Short.', id: 'm1' }]),
  ).rejects.toThrow('expectedRevision');
});

it('shows the full playbook for a plugin profile and saves it through the plugin after approval', async () => {
  const f = await fixture();
  let stored = { text: 'Raw.', revision: 'r1' };
  f.sources.register('crm', {
    list: () => [{ name: 'deal', source: 'test:deal', files: { 'SOUL.md': 'Deal.', 'AGENTS.md': stored.text } }],
    readPlaybook: async () => stored,
    writePlaybook: async (_name, input) =>
      input.expectedRevision === stored.revision ? (stored = { text: input.text, revision: 'r2' }) : undefined,
  });
  expect(await f.bind().readPlaybook('deal')).toEqual({ text: 'Raw.', revision: 'r1' });
  const request = await f.approve('writePlaybook', 'deal', {
    text: 'Call every lead back within a day.',
    expectedRevision: 'r1',
  });
  expect(request.card).toMatchObject({
    source: 'Profiles',
    title: 'Edit playbook: deal',
    content: 'Call every lead back within a day.',
  });
  await expect(request.replay()).resolves.toEqual({ revision: 'r2' });
  await expect(request.replay()).rejects.toMatchObject({ status: 409 });
});

it('reviews and replays edits, the default and memory notes with the exact texts', async () => {
  const f = await fixture();
  const read = f.bind();
  const detail = (await read.read('rhea')) as { revisions: Record<string, string> };
  expect(await read.status('rhea')).toBeDefined();

  const edit = await f.approve('edit', 'rhea', [
    { section: 'persona', revision: detail.revisions.persona, values: { text: 'Be brief.' } },
    { section: 'identity', revision: detail.revisions.identity, values: { name: 'Rhea', bio: null } },
  ]);
  expect(edit.card).toMatchObject({ title: 'Edit profile: rhea' });
  expect(edit.card.details?.map(({ label }) => label)).toEqual(['Profile', 'Persona', 'Identity']);
  expect(edit.card.content).toBe('Persona\n\nBe brief.\n\nBio\n\n(cleared)');
  await expect(edit.replay()).resolves.toMatchObject({ revisions: expect.any(Object) });
  await expect(f.namespace.approval!.edit!.resolve!(['rhea', 'not edits'])).rejects.toThrow('section edits');

  const setDefault = await f.approve('setDefault', 'rhea');
  expect(setDefault.card).toMatchObject({
    title: 'Default profile: rhea',
    details: [{ value: 'rhea' }, { value: 'None' }],
  });
  await expect(setDefault.replay()).resolves.toMatchObject({ revision: expect.any(String) });
  const clear = await f.approve('setDefault', null);
  expect(clear.card).toMatchObject({
    title: 'Clear the default profile',
    details: [{ value: 'None' }, { value: 'rhea' }],
  });

  const remember = await f.approve('writeMemory', 'rhea', { title: 'Tone', body: 'Short.' });
  expect(remember.card).toMatchObject({ title: 'Remember: Tone', content: 'Short.' });
  const note = (await remember.replay()) as { id: string; revision: number };
  const listed = (await read.listMemory('rhea', { query: 'Tone' })) as { entries: { id: string }[] };
  expect(listed.entries.map(({ id }) => id)).toContain(note.id);
  expect(await read.readMemory('rhea', note.id)).toMatchObject({ title: 'Tone' });
  const forget = await f.approve('forgetMemory', 'rhea', note.id, note.revision);
  expect(forget.card).toMatchObject({ title: 'Forget: Tone', content: 'Short.' });
  await expect(forget.replay()).resolves.toBeUndefined();
  await expect(f.namespace.approval!.forgetMemory!.resolve!(['rhea', note.id, 'one'])).rejects.toThrow('revision');
});

it('localizes approval chrome at creation without changing reviewed memory content', async () => {
  const f = await fixture();
  let locale: string | undefined;
  const namespace = createProfileAdminNamespace({
    ...f.options,
    translate: (key, fallback, vars) =>
      translateMessage(
        {
          'zh-CN': {
            'profile.approval.source': '配置档案',
            'profile.approval.rememberTitle': '记住：{title}',
            'profile.approval.addMemorySummary': '将此笔记添加到配置档案记忆中。',
            'profile.approval.profile': '配置档案',
          },
        },
        locale,
        key,
        fallback,
        vars,
      ),
  });
  const policy = namespace.approval!.writeMemory!;
  const note = { title: 'Exact title', body: 'Exact body: /path/to/file' };
  const args = ['rhea', note];
  const describe = () => policy.describe(args[0], { arguments: args } as never);
  const english = await describe();
  expect(english).toMatchObject({ source: 'Profiles', title: 'Remember: Exact title', content: note.body });
  locale = 'zh-CN';
  const chinese = await describe();
  expect(chinese).toMatchObject({
    source: '配置档案',
    title: '记住：Exact title',
    details: [{ label: '配置档案', value: 'rhea' }],
    content: note.body,
  });
  locale = 'en';
  expect((await describe()).title).toBe(english.title);
  expect(chinese.title).toBe('记住：Exact title');
});

it('pins both full script versions and the saving session in human owner-only approval', async () => {
  const f = await fixture();
  const place = { profile: 'rhea', session: 'closed-session' };
  const permanent = await f.scripts.write({ profile: 'rhea' }, 'routine', 'export const version = "old";');
  const pending = await f.scripts.write(place, 'routine', 'export const version = "new";');
  expect(await f.bind().listScripts('rhea')).toMatchObject({ pending: [{ ...pending, session: place.session }] });
  expect(await f.bind().readScript('rhea', 'routine', place.session)).toMatchObject({
    code: 'export const version = "new";',
  });
  for (const member of ['promoteScript', 'discardScript', 'removeScript']) {
    expect(f.namespace.approval![member]).toMatchObject({ requirement: 'human', ownerOnly: true });
    await expect(f.bind()[member]('rhea', 'routine', place.session)).rejects.toThrow('after the owner approves');
    await expect(f.bind({ approvedCall: { approvalId: 'a' } })[member]('rhea', 'routine')).rejects.toThrow(
      'review details',
    );
  }
  const request = await f.approve('promoteScript', 'rhea', 'routine', place.session);
  expect(request.resolved).toEqual([
    'rhea',
    {
      profileReview: {
        source: { ...pending, session: place.session, code: 'export const version = "new";' },
        permanent: { ...permanent, code: 'export const version = "old";' },
      },
    },
  ]);
  expect(request.card).toMatchObject({
    title: 'Replace permanent script: routine',
    content:
      'Current permanent source\n\nexport const version = "old";\n\nPending source\n\nexport const version = "new";',
  });
  expect(request.card.details).toEqual([
    { label: 'Profile', value: 'rhea' },
    { label: 'Saving session', value: place.session },
    { label: 'Reviewed revision', value: pending.revision },
    { label: 'Permanent revision', value: permanent.revision },
  ]);
  const read = vi.spyOn(f.admin.host, 'readScript');
  await expect(request.replay()).resolves.toEqual({ ...pending, pendingRemoved: true });
  expect(read).not.toHaveBeenCalled();
  await expect(request.replay()).rejects.toMatchObject({ status: 404 });
});

it.each(['pending', 'permanent'] as const)('refuses promotion when the reviewed %s source changes', async (changed) => {
  const f = await fixture();
  const place = { profile: 'rhea', session: 'saving-session' };
  const pending = await f.scripts.write(place, 'routine', 'export const n = 2;');
  const permanent = await f.scripts.write({ profile: 'rhea' }, 'routine', 'export const n = 1;');
  const request = await f.approve('promoteScript', 'rhea', 'routine', place.session);
  await f.scripts.write(
    changed === 'pending' ? place : { profile: 'rhea' },
    'routine',
    'export const n = 3;',
    changed === 'pending' ? pending.revision : permanent.revision,
  );
  await expect(request.replay()).rejects.toMatchObject({ status: 409 });
  expect(await f.scripts.read(place, 'routine')).toBe(
    changed === 'pending' ? 'export const n = 3;' : 'export const n = 2;',
  );
});

it.each(['discardScript', 'removeScript'])('reviews full source and fences %s replay', async (member) => {
  const f = await fixture();
  const place = { profile: 'rhea', ...(member === 'discardScript' ? { session: 'closed-session' } : {}) };
  const code = 'export const exact = "  keep whitespace  ";\n';
  const script = await f.scripts.write(place, 'routine', code);
  const args = ['rhea', 'routine', ...(place.session ? [place.session] : [])];
  const request = await f.approve(member, ...args);
  expect(request.card.content).toBe(code);
  await f.scripts.write(place, 'routine', 'export const changed = true;', script.revision);
  await expect(request.replay()).rejects.toMatchObject({ status: 409 });
  const fresh = await f.approve(member, ...args);
  await expect(fresh.replay()).resolves.toBeUndefined();
  expect(await f.scripts.read(place, 'routine')).toBeUndefined();
});

it('rechecks Help, main-agent, cancellation and disposal guards before script replay', async () => {
  const f = await fixture();
  const place = { profile: 'rhea', session: 'saving-session' };
  await f.scripts.write(place, 'routine', 'export const n = 1;');
  const request = await f.approve('promoteScript', 'rhea', 'routine', place.session);
  const approvedCall = { approvalId: 'a' };
  await expect(f.bind({ caller: 'child', approvedCall }).promoteScript(...request.resolved)).rejects.toThrow(
    'main agent',
  );
  f.selection.state.mode = [];
  const cancelled = new AbortController();
  cancelled.abort();
  await expect(f.bind({ approvedCall, signal: cancelled.signal }).promoteScript(...request.resolved)).rejects.toThrow();
  let dispose!: () => void;
  const bound = f.bind({
    approvedCall,
    onDispose: (callback: () => void) => {
      dispose = callback;
    },
  });
  dispose();
  await expect(bound.promoteScript(...request.resolved)).rejects.toThrow('disposed');
  await expect(f.namespace.approval!.promoteScript!.resolve!(['rhea', { profileReview: {} }])).rejects.toThrow(
    'reserved',
  );
  expect(await f.scripts.read({ profile: 'rhea' }, 'routine')).toBeUndefined();
  await expect(request.replay()).resolves.toMatchObject({ pendingRemoved: true });
});

it('binds full objective evidence to the reviewed revision, refuses stale decisions and reads back after reconnect', async () => {
  const f = await fixture();
  const call = { signal: new AbortController().signal };
  const objective = {
    id: 'inbox',
    measure: 'Inbox checks',
    target: 2,
    unit: 'sweeps',
    doneCondition: 'Classify new requests',
    requiredEvidence: 'Report reference',
    deadline: '2028-10-10T15:00+11:00',
  };
  const revision = (await f.admin.host.read('rhea', call)).revisions.settings!;
  const edit = { section: 'settings' as const, revision, values: { objectives: [objective] } };
  const pending = await f.approve('edit', 'rhea', [edit]);
  expect(f.namespace.approval!.edit).toMatchObject({ requirement: 'human', ownerOnly: true });
  expect(pending.card.content).toContain(objective.requiredEvidence);
  expect(pending.card.content).toContain('Objectives before');
  expect(pending.card.details).toContainEqual({ label: 'Settings revision', value: revision });
  expect(pending.card.summary).toContain('does not authorize work');
  const other = await f.approve('edit', 'rhea', [{ ...edit, values: { objectives: [{ ...objective, target: 3 }] } }]);
  await expect(f.admin.forSource('mail').edit('rhea', [edit], call)).rejects.toMatchObject({ status: 403 });
  await expect(
    f.approve('edit', 'rhea', [{ ...edit, values: { objectives: [{ ...objective, measure: 'x'.repeat(65536) }] } }]),
  ).rejects.toThrow('too long');
  expect((await f.admin.host.read('rhea', call)).objectives).toBeUndefined();
  const applied = await pending.replay();
  await expect(other.replay()).rejects.toMatchObject({ status: 409 });
  await expect(f.approve('edit', 'rhea', [edit])).rejects.toThrow('current settings revision');
  const reconnected = createProfileAdmin({ ...f.admin.dependencies });
  const current = await reconnected.host.read('rhea', call);
  expect(current.objectives).toEqual([objective]);
  expect(applied).toEqual({ revisions: { settings: current.revisions.settings } });
  const removal = await f.approve('edit', 'rhea', [
    { ...edit, revision: current.revisions.settings, values: { objectives: null } },
  ]);
  expect(removal.card.content).toContain(objective.requiredEvidence);
  await removal.replay();
  expect((await reconnected.host.read('rhea', call)).objectives).toBeUndefined();
});

it('reviews only repository routines, preserves the existing identity and refuses stale or redirected saves', async () => {
  const f = await fixture();
  const root = path.join(f.home, 'workspace', '.po');
  const directory = path.join(root, 'agents', 'rhea');
  const sidecar = path.join(directory, 'profile.yaml');
  const original = 'version: 1\ntimezone: UTC # keep\n';
  fs.mkdirSync(directory, { recursive: true });
  fs.writeFileSync(path.join(root, 'profiles.yaml'), 'profiles:\n  roots: [.po/agents]\n');
  fs.writeFileSync(path.join(directory, 'SOUL.md'), 'Workspace persona');
  fs.writeFileSync(sidecar, original);
  const read = async () => (await f.bind().read('rhea')) as ManagementProfileDetail;
  const before = await read();
  expect(before).toMatchObject({ origin: 'repository', editableSections: ['settings'], timezone: 'UTC' });
  await expect(f.bind().list()).resolves.toMatchObject({
    profiles: expect.arrayContaining([expect.objectContaining({ name: 'rhea', editableSections: ['settings'] })]),
  });
  await expect(f.bind().status('rhea')).resolves.toEqual({ sessions: [] });
  const routines = [{ id: 'triage', objective: 'Review Ideas', checks: ['Report the ticket IDs'] }];
  const edit = { section: 'settings' as const, revision: before.revisions.settings!, values: { routines } };
  const input = await f.options.workspaceInput(new AbortController().signal);
  expect((await editManagementBatchResponse(input, [edit], new URLSearchParams({ name: 'rhea' }))).status).toBe(403);
  const other = { ...edit, values: { timezone: 'America/New_York' } };
  await expect(f.approve('edit', 'rhea', [other])).rejects.toThrow('Only routines');
  const approved = f.bind({ approvedCall: { approvalId: 'a' } });
  await expect(approved.edit('rhea', [other])).rejects.toMatchObject({ status: 403 });
  await expect(approved.edit('rhea', [edit])).rejects.toMatchObject({ status: 403 });
  await expect(f.bind().edit('rhea', [edit])).rejects.toThrow('owner approves');
  const request = await f.approve('edit', 'rhea', [edit]);
  await expect(approved.edit('rhea', [other], request.resolved[2])).rejects.toMatchObject({ status: 403 });
  expect(request.card.details).toContainEqual({ label: 'Repository profile', value: '.po/agents/rhea/profile.yaml' });
  expect(request.card.content).toContain(JSON.stringify(routines, null, 2));
  expect(fs.readFileSync(sidecar, 'utf8')).toBe(original);
  const saved = await request.replay();
  const current = await read();
  expect(saved).toEqual({ revisions: current.revisions });
  expect(current.routines).toEqual(routines);
  expect(fs.readFileSync(sidecar, 'utf8').startsWith(original)).toBe(true);
  await expect(request.replay()).rejects.toMatchObject({ status: 409 });
  const removal = await f.approve('edit', 'rhea', [
    { ...edit, revision: current.revisions.settings, values: { routines: null } },
  ]);
  await removal.replay();
  expect(fs.readFileSync(sidecar, 'utf8')).toBe(original);
  const redirected = await f.approve('edit', 'rhea', [edit]);
  const outside = path.join(f.home, 'elsewhere.yaml');
  fs.renameSync(sidecar, outside);
  fs.symlinkSync(outside, sidecar);
  await expect(redirected.replay()).rejects.toMatchObject({ status: 409 });
  expect(fs.readFileSync(outside, 'utf8')).toBe(original);
  expect(fs.existsSync(path.join(f.home, '.po', 'agents', 'rhea', 'profile.yaml'))).toBe(false);
});

it('requires an isolated, revision-bound owner review for routine replacement and removal', async () => {
  const f = await fixture();
  const call = { signal: new AbortController().signal };
  const read = () => f.admin.host.read('rhea', call);
  const revision = (await read()).revisions.settings!;
  const routines = [
    {
      id: 'publish',
      objective: 'Publish updates',
      checks: ['Cite the published URL'],
      kpis: [{ id: 'x', action: 'Publish X', target: 2, window: 'daily' as const, timezone: 'UTC' }],
    },
  ];
  const edit = { section: 'settings' as const, revision, values: { routines } };
  for (const client of [f.admin.host, f.admin.forSource('mail')])
    await expect(client.edit('rhea', [edit], call)).rejects.toMatchObject({ status: 403 });
  await expect(f.bind().edit('rhea', [edit])).rejects.toThrow('owner approves');
  await expect(f.bind({ caller: 'child', approvedCall: { approvalId: 'a' } }).edit('rhea', [edit])).rejects.toThrow(
    'main agent',
  );
  await expect(f.approve('edit', 'rhea', [{ ...edit, values: { routines, timezone: 'UTC' } }])).rejects.toThrow(
    'separately',
  );
  const approved = f.bind({ approvedCall: { approvalId: 'a' } });
  await expect(approved.edit('rhea', [{ ...edit, values: { routines, timezone: 'UTC' } }])).rejects.toMatchObject({
    status: 400,
  });
  await expect(
    approved.edit('rhea', [
      edit,
      { section: 'playbook', revision: (await read()).revisions.playbook, values: { text: 'Unreviewed' } },
    ]),
  ).rejects.toMatchObject({ status: 400 });
  expect((await read()).revisions.settings).toBe(revision);
  const request = await f.approve('edit', 'rhea', [edit]);
  expect(request.card.content).toBe(
    'Routines before\n\nnull\n\nRoutines after\n\n' + JSON.stringify(routines, null, 2),
  );
  expect(request.card.details).toContainEqual({ label: 'Settings revision', value: revision });
  await request.replay();
  await expect(request.replay()).rejects.toMatchObject({ status: 409 });
  await expect(f.approve('edit', 'rhea', [edit])).rejects.toThrow('current settings revision');
  const current = await read();
  expect(current.routines).toEqual(routines);
  const remove = await f.approve('edit', 'rhea', [
    { ...edit, revision: current.revisions.settings, values: { routines: null } },
  ]);
  expect(remove.card.content).toContain(JSON.stringify(routines, null, 2));
  await remove.replay();
  expect((await read()).routines).toBeUndefined();
});

it.each(['rhea', 'rooreel'])('requests only owner approval for %s objectives outside Help', async (name) => {
  const f = await fixture(false);
  const file = path.join(f.home, '.po', 'profile-objectives.json');
  const open = async (source = 'unsendbox:mailbox') => {
    const sourceObjectives = await loadSourceObjectives(f.admin.dependencies.path, f.admin.dependencies.fs, file);
    const sources = createProfileSources(undefined, sourceObjectives);
    sources.register('mail', { list: () => [{ name: 'rooreel', source, files: { 'SOUL.md': 'Inbox.' } }] });
    const admin = createProfileAdmin({ ...f.admin.dependencies, sources: () => sources, sourceObjectives });
    return { sources, admin };
  };
  const { admin } = await open();
  let selection = name;
  const ns = createProfileObjectivesNamespace({ ...f.options, admin: () => admin }, () => selection);
  expect(ns.when).toBeUndefined();
  expect(ns.access?.caller).toBe('main');
  const bind = (approved = false) =>
    ns.bind({
      sessionId: 'session',
      caller: 'main',
      signal: new AbortController().signal,
      onDispose: () => undefined,
      ...(approved ? { approvedCall: { approvalId: 'a' } } : {}),
    } as unknown as Parameters<PoCodemodeNamespace['bind']>[0]) as {
      read(): Promise<{ revision: string; objectives: unknown }>;
      set(...args: unknown[]): Promise<{ revision: string }>;
    };
  const { revision } = await bind().read();
  const objectives = [
    {
      id: 'inbox',
      measure: 'Inbox checks',
      target: 2,
      unit: 'sweeps',
      doneCondition: 'Classify new requests',
      requiredEvidence: 'Report reference',
      deadline: '2028-10-10T15:00+11:00',
    },
  ];
  const policy = ns.approval!.set!;
  expect(policy).toMatchObject({ requirement: 'human', ownerOnly: true });
  const args = (await policy.resolve!([name, revision, objectives])) as unknown[];
  expect((await policy.describe(name, { arguments: args } as never)).content).toContain('Report reference');
  await expect(bind().set(...args)).rejects.toThrow('owner approves');
  selection = 'another';
  await expect(bind(true).set(...args)).rejects.toThrow('selected profile');
  selection = name;
  expect((await bind().read()).objectives).toBeNull();
  const saved = await bind(true).set(...args);
  await expect(bind(true).set(...args)).rejects.toMatchObject({ status: 409 });
  expect(await bind().read()).toEqual({ name, revision: saved.revision, objectives });
  if (name === 'rooreel') {
    expect((await open()).sources.list()[0]?.objectives).toEqual(objectives);
    expect((await open('unsendbox:other')).sources.list()[0]?.objectives).toBeUndefined();
  }
  await bind(true).set(name, saved.revision, null);
  expect((await bind().read()).objectives).toBeNull();
});

it('projects only profileObjectives.read to fork-readonly and keeps child blocked', async () => {
  const f = await fixture();
  const ns = createProfileObjectivesNamespace(f.options, () => 'rhea');
  expect(() =>
    ns.bind({
      sessionId: 'session',
      caller: 'child',
      signal: new AbortController().signal,
      onDispose: () => undefined,
    }),
  ).toThrow('main agent');
  let dispose: (() => void) | undefined;
  const bound = ns.bind({
    sessionId: 'session',
    caller: 'fork-readonly',
    signal: new AbortController().signal,
    onDispose(fn: () => void | Promise<void>) {
      dispose = () => {
        void fn();
      };
    },
  } as unknown as Parameters<PoCodemodeNamespace['bind']>[0]) as Record<string, unknown>;
  expect(Object.keys(bound)).toEqual(['read']);
  expect(bound.set).toBeUndefined();
  expect(await (bound.read as () => Promise<{ name: string; objectives: unknown }>)()).toMatchObject({
    name: 'rhea',
    objectives: null,
  });
  dispose?.();
  await expect((bound.read as () => Promise<unknown>)()).rejects.toThrow();
});
