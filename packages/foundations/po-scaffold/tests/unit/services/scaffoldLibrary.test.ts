import { readFile } from 'node:fs/promises';

import {
  formatMessage,
  PO_LANG_CONTRACT,
  PO_PERSON_LOCALE_CONTRACT,
  type PoLangService,
} from '@agimon-ai/po-core/locale';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { Effect } from 'effect';
import { describe, expect, it } from 'vitest';

import { SCAFFOLD_ERROR_CODES } from '../../../src/constants/scaffold';
import { createScaffoldLibrary } from '../../../src/services/scaffoldLibrary';
import { createLocalScaffoldAuthority } from '../../../src/services/scaffoldLibrary/localAuthority';
import {
  classifyScaffoldError,
  createScaffoldAuthorNamespace,
  createScaffoldNamespace,
  scaffoldAuthorApproval,
} from '../../../src/services/scaffoldNamespace';
import { createScaffoldRegistry } from '../../../src/services/scaffoldRegistry';
import { createScaffoldSettingsApi } from '../../../src/services/scaffoldSettingsApi';
import { createScaffoldTemplates } from '../../../src/services/scaffoldTemplates';
import type { ScaffoldDirectories, ScaffoldSetScope, ScaffoldSetSource } from '../../../src/types/scaffold';
import { memoryFs, type MemoryFsOptions } from '../../helpers/memoryFs';

const testPath = createNodePlatform().path;

const HOST = '/home/.po/scaffolds';
const PERSONAL = '/people/sam/scaffolds';
const REPO = '/repo';
const signal = new AbortController().signal;

const YAML = (label: string) => `label: ${label}
description: ${label} sets
boilerplate:
  - name: doc
    description: A document
    folder: '{{ title }}'
    variables_schema:
      type: object
      properties: { title: { type: string } }
      required: [title]
    includes:
      - README.md
features: []
`;

const source = (id: string, label: string): ScaffoldSetSource => ({
  id,
  label,
  description: '',
  readTemplate: async (file) =>
    file === 'scaffold.yaml' ? YAML(label) : file === 'README.md.liquid' ? '# {{ title }}' : '',
});

function setup(options: MemoryFsOptions & { folders?: () => ScaffoldDirectories } = {}) {
  const memory = memoryFs(options);
  const registry = createScaffoldRegistry();
  const library = createScaffoldLibrary({
    path: testPath,
    fs: memory.fs,
    invocation: { runExit: Effect.runPromiseExit },
    packaged: () => [
      { source: source('docs', 'Built-in docs'), origin: 'builtin', owner: 'po' },
      ...registry.list().map(({ source: set, owner }) => ({ source: set, origin: 'plugin' as const, owner })),
    ],
    directories: async () => (options.folders ?? (() => ({ host: HOST })))(),
    workspaceRoot: REPO,
  });
  return { ...memory, registry, library };
}

const draft = (scope: ScaffoldSetScope, id: string, files: Record<string, string> = {}) => ({
  scope,
  id,
  label: `${scope} ${id}`,
  description: 'Saved by a test',
  files: { 'scaffold.yaml': YAML(id), 'README.md.liquid': '# {{ title }}', ...files },
});

describe('mounted scaffold reads', () => {
  it.each([false, true])('bounds snapshot reads and releases active readers (cancel: %s)', async (cancel) => {
    const { fs, put } = memoryFs();
    const root = HOST + '/notes/';
    put(root + 'scaffold.yaml', YAML('notes'));
    const names = Array.from({ length: 12 }, (_, index) => 'file-' + index);
    for (const name of names) put(root + name, name);
    let full!: () => void;
    let release!: () => void;
    const ready = new Promise<void>((resolve) => {
      full = resolve;
    });
    const gate = new Promise<void>((resolve) => {
      release = resolve;
    });
    let active = 0;
    let started = 0;
    let peak = 0;
    const library = createScaffoldLibrary({
      path: testPath,
      fs: {
        ...fs,
        async readTextFile(file, context) {
          if (file.startsWith(root + 'file-')) {
            started++;
            active++;
            peak = Math.max(peak, active);
            if (active === 8) full();
            const aborted = new Promise<void>((resolve) =>
              context.abortSignal?.addEventListener('abort', () => resolve(), { once: true }),
            );
            await Promise.race([gate, aborted]);
            active--;
            context.abortSignal?.throwIfAborted();
          }
          return fs.readTextFile(file, context);
        },
      },
      invocation: { runExit: Effect.runPromiseExit },
      packaged: () => [],
      directories: async () => ({ host: HOST }),
    });
    const controller = new AbortController();
    const pending = library.readFiles({ scope: 'host', id: 'notes' }, controller.signal);
    await ready;
    if (cancel) {
      controller.abort(new Error('stopped'));
      await expect(pending).rejects.toThrow('stopped');
      expect(started).toBe(8);
      release();
    } else {
      release();
      const files = await pending;
      expect(Object.keys(files)).toEqual([...names, 'scaffold.yaml'].sort());
      expect(started).toBe(names.length);
    }
    expect(peak).toBe(8);
    expect(active).toBe(0);
  });
});

describe('scaffold registry', () => {
  it('registers one set per id and forgets it on dispose', () => {
    const registry = createScaffoldRegistry();
    const registration = registry.register(source('slides', 'Slides'), '@acme/slides');
    expect(() => registry.register(source('slides', 'Other'), '@acme/other')).toThrow('already registered');
    expect(registry.list()).toEqual([expect.objectContaining({ owner: '@acme/slides' })]);
    registration.dispose();
    expect(registry.list()).toEqual([]);
  });

  it("stacks one owner's replacement over its retiring registration", () => {
    const registry = createScaffoldRegistry();
    const retiring = registry.register(source('slides', 'Slides'), '@acme/slides');
    const replacement = registry.register(source('slides', 'Slides v2'), '@acme/slides');
    expect(registry.list()).toEqual([
      expect.objectContaining({ source: expect.objectContaining({ label: 'Slides v2' }) }),
    ]);
    retiring.dispose();
    expect(registry.list()).toEqual([
      expect.objectContaining({ source: expect.objectContaining({ label: 'Slides v2' }) }),
    ]);
    replacement.dispose();
    expect(registry.list()).toEqual([]);
  });
});

describe('scaffold library', () => {
  it('lets a later source replace an earlier one by id: builtin, plugin, host, workspace', async () => {
    const { registry, library } = setup();
    registry.register(source('docs', 'Plugin docs'), '@acme/docs');
    await library.save(draft('host', 'docs'), signal);
    await library.save(draft('workspace', 'docs'), signal);
    const [docs, ...rest] = await library.list(signal);
    expect(rest).toEqual([]);
    expect(docs).toMatchObject({
      origin: 'workspace',
      overrides: 'host',
      label: 'workspace docs',
      path: '.po/scaffolds/docs',
    });
    expect((await library.open('docs', signal)).view.origin).toBe('workspace');
  });

  it('lets a workspace turn back on a set the host turned off, and off again', async () => {
    const { library, files } = setup();
    await library.setEnabled({ scope: 'host', id: 'docs', enabled: false }, signal);
    expect((await library.list(signal))[0]?.enabled).toBe(false);
    await expect(library.open('docs', signal)).rejects.toThrow('turned off');

    await library.setEnabled({ scope: 'workspace', id: 'docs', enabled: true }, signal);
    expect((await library.list(signal))[0]?.enabled).toBe(true);
    expect(JSON.parse(String(files.get(`${REPO}/.po/scaffolds/settings.json`)!))).toEqual({
      disabled: [],
      enabled: ['docs'],
    });

    await library.setEnabled({ scope: 'workspace', id: 'docs', enabled: false }, signal);
    expect((await library.list(signal))[0]?.enabled).toBe(false);
    // Turning on where the host already allows it records nothing to override.
    await library.setEnabled({ scope: 'host', id: 'docs', enabled: true }, signal);
    await library.setEnabled({ scope: 'workspace', id: 'docs', enabled: true }, signal);
    expect(JSON.parse(String(files.get(`${REPO}/.po/scaffolds/settings.json`)!))).toEqual({
      disabled: [],
      enabled: [],
    });
  });

  it('refuses a draft that is malformed, escapes its folder, or names missing files, writing nothing', async () => {
    const { library, files } = setup();
    await expect(library.save(draft('host', 'Bad Id'), signal)).rejects.toThrow();
    await expect(library.save(draft('host', 'notes', { '../escape.md': 'x' }), signal)).rejects.toThrow();
    await expect(
      library.save({ ...draft('host', 'notes'), files: { 'scaffold.yaml': YAML('notes') } }, signal),
    ).rejects.toThrow('does not have: README.md');
    await expect(
      library.save(draft('host', 'notes', { 'scaffold.yaml': 'boilerplate: nope' }), signal),
    ).rejects.toThrow('invalid scaffold.yaml');
    expect(files.size).toBe(0);
  });

  it('keeps the previous set when replacing it fails', async () => {
    let failing = false;
    const { library, files } = setup({ failRename: (from) => failing && from.includes('.staging-') });
    await library.save(draft('host', 'notes'), signal);
    failing = true;
    await expect(library.save(draft('host', 'notes', { 'extra.md': 'new' }), signal)).rejects.toThrow('busy');
    expect(await library.readFiles({ scope: 'host', id: 'notes' }, signal)).toEqual({
      'README.md.liquid': '# {{ title }}',
      'scaffold.yaml': expect.stringContaining('label: host notes'),
    });
    expect([...files.keys()].some((file) => file.includes('.previous-') || file.includes('.staging-'))).toBe(false);
  });

  it('commits exactly one of two saves approved against one baseline, and keeps the winner intact', async () => {
    const { library } = setup();
    await library.save(draft('host', 'notes'), signal);
    const [a, b] = await Promise.all(
      ['a.md', 'b.md'].map((file) => library.prepareSave(draft('host', 'notes', { [file]: file }), signal)),
    );
    const results = await Promise.allSettled(
      [a!, b!].map((prepared) => library.save({ ...prepared.draft, baseline: prepared.baseline }, signal)),
    );
    expect(results.map((result) => result.status).sort()).toEqual(['fulfilled', 'rejected']);
    const winner = results[0]!.status === 'fulfilled' ? a! : b!;
    expect(await library.readFiles({ scope: 'host', id: 'notes' }, signal)).toEqual(winner.draft.files);
  });

  it('refuses at commit when the set changed after approval, changing nothing', async () => {
    const { library } = setup();
    await library.save(draft('host', 'notes'), signal);
    const pendingSave = await library.prepareSave(draft('host', 'notes', { 'pending.md': 'x' }), signal);
    const pendingRemove = await library.prepareRemove({ scope: 'host', id: 'notes' }, signal);
    await library.save(draft('host', 'notes', { 'other.md': 'replaced meanwhile' }), signal);
    const replaced = await library.readFiles({ scope: 'host', id: 'notes' }, signal);
    await expect(library.save({ ...pendingSave.draft, baseline: pendingSave.baseline }, signal)).rejects.toThrow(
      'changed since approval',
    );
    await expect(
      library.remove({ scope: 'host', id: 'notes', baseline: pendingRemove.baseline }, signal),
    ).rejects.toThrow('changed since approval');
    expect(await library.readFiles({ scope: 'host', id: 'notes' }, signal)).toEqual(replaced);
  });

  it('refuses a pending first save when the scope now maps to another folder', async () => {
    let host = HOST;
    const { library, files } = setup({ folders: () => ({ host }) });
    const pending = await library.prepareSave(draft('host', 'notes'), signal);
    expect(pending.baseline).toMatchObject({ target: `${HOST}/notes`, digest: 'absent' });
    host = '/elsewhere/scaffolds';
    await expect(library.save({ ...pending.draft, baseline: pending.baseline }, signal)).rejects.toThrow(
      'changed since approval',
    );
    expect([...files.keys()]).toEqual([]);
  });

  it('refuses at once while another save holds the lock, and never removes a lock it did not create', async () => {
    let paused: (() => void) | undefined;
    let reached: () => void = () => {};
    const atPause = new Promise<void>((resolve) => (reached = resolve));
    const { library } = setup({
      // Pauses the first staged write only, while that save holds the lock.
      beforeWrite: (target) =>
        target.includes('.staging-') && !paused
          ? new Promise<void>((resolve) => {
              paused = resolve;
              reached();
            })
          : Promise.resolve(),
    });
    const first = library.save(draft('host', 'notes'), signal);
    await atPause;
    // No waiting and no takeover, however often it is asked.
    for (let attempt = 0; attempt < 3; attempt += 1) {
      await expect(library.save(draft('host', 'notes', { 'b.md': 'b' }), signal)).rejects.toThrow('scaffold_locked');
    }
    paused!();
    await first;
    expect(await library.readFiles({ scope: 'host', id: 'notes' }, signal)).toHaveProperty(['README.md.liquid']);
  });

  it('never reads a template through a symlink, and shows a broken folder with its reason', async () => {
    const { library, put, link } = setup();
    put('/etc/secret', 'top secret');
    put(`${HOST}/leaky/scaffold.yaml`, YAML('leaky'));
    link(`${HOST}/leaky/README.md.liquid`, '/etc/secret');
    put(`${HOST}/broken/scaffold.yaml`, 'boilerplate: nope');
    put('/etc/outside.yaml', YAML('outside'));
    link(`${HOST}/linked/scaffold.yaml`, '/etc/outside.yaml');

    const { source: leaky } = await library.open('leaky', signal);
    await expect(leaky.readTemplate('README.md.liquid')).resolves.toBe('');
    await expect(leaky.readTemplate('../../../../etc/secret')).rejects.toThrow('inside the workspace');
    const broken = (await library.list(signal)).find((set) => set.id === 'broken');
    expect(broken).toMatchObject({
      origin: 'host',
      templates: [],
      error: expect.stringContaining('invalid scaffold.yaml'),
    });
    await expect(library.open('broken', signal)).rejects.toThrow('invalid scaffold.yaml');
    // A symlinked scaffold.yaml is not read: the folder shows as broken instead of offering the outside set.
    expect((await library.list(signal)).find((set) => set.id === 'linked')).toMatchObject({
      templates: [],
      error: expect.any(String),
    });
    await library.remove({ scope: 'host', id: 'broken' }, signal);
    await expect(library.remove({ scope: 'host', id: 'broken' }, signal)).rejects.toThrow('no host template set');
  });

  it('refuses host or workspace changes where that level has no folder', async () => {
    const { fs } = memoryFs();
    const library = createScaffoldLibrary({ path: testPath, fs, packaged: () => [] });
    await expect(library.setEnabled({ scope: 'workspace', id: 'docs', enabled: false }, signal)).rejects.toThrow(
      'unavailable here',
    );
    await expect(library.save(draft('personal', 'notes'), signal)).rejects.toThrow('Personal template sets');
    await expect(library.scopes(signal)).resolves.toEqual([]);
    await expect(library.open('docs', signal)).rejects.toThrow('Unknown template set');
  });
});

describe('scaffold library with a personal level', () => {
  const hosted = () => setup({ folders: () => ({ host: HOST, personal: PERSONAL }) });

  it('stacks org, then personal, then workspace, by id', async () => {
    const { library } = hosted();
    await expect(library.scopes(signal)).resolves.toEqual(['host', 'personal', 'workspace']);
    await library.save(draft('host', 'notes'), signal);
    await library.save(draft('personal', 'notes'), signal);
    expect((await library.list(signal)).find((set) => set.id === 'notes')).toMatchObject({
      origin: 'personal',
      overrides: 'host',
      label: 'personal notes',
    });
    await library.save(draft('workspace', 'notes'), signal);
    expect((await library.open('notes', signal)).view).toMatchObject({ origin: 'workspace', overrides: 'personal' });
  });

  it('lets a person turn back on what their org turned off, and a repository overrule both', async () => {
    const { library, files } = hosted();
    const docs = async () => (await library.list(signal)).find((set) => set.id === 'docs');
    await library.setEnabled({ scope: 'host', id: 'docs', enabled: false }, signal);
    expect(await docs()).toMatchObject({ enabled: false, hostEnabled: false });

    await library.setEnabled({ scope: 'personal', id: 'docs', enabled: true }, signal);
    expect(await docs()).toMatchObject({ enabled: true, hostEnabled: false });
    expect(JSON.parse(String(files.get(`${PERSONAL}/settings.json`)!))).toEqual({ disabled: [], enabled: ['docs'] });

    await library.setEnabled({ scope: 'workspace', id: 'docs', enabled: false }, signal);
    expect(await docs()).toMatchObject({ enabled: false });
    // On over a personal on records nothing: there is nothing below to override.
    await library.setEnabled({ scope: 'workspace', id: 'docs', enabled: true }, signal);
    expect(JSON.parse(String(files.get(`${REPO}/.po/scaffolds/settings.json`)!))).toEqual({
      disabled: [],
      enabled: [],
    });

    // A person's off wins over their org's on.
    await library.setEnabled({ scope: 'host', id: 'docs', enabled: true }, signal);
    await library.setEnabled({ scope: 'personal', id: 'docs', enabled: false }, signal);
    expect(await docs()).toMatchObject({ enabled: false, hostEnabled: true });
  });

  it('asks for the folders on every call, so a level that goes away disappears at once', async () => {
    let member = true;
    const { library } = setup({
      folders: () => (member ? { host: HOST, personal: PERSONAL } : { personal: PERSONAL }),
    });
    await library.save(draft('host', 'org-notes'), signal);
    expect((await library.list(signal)).map((set) => set.id)).toContain('org-notes');
    member = false;
    expect((await library.list(signal)).map((set) => set.id)).not.toContain('org-notes');
    await expect(library.remove({ scope: 'host', id: 'org-notes' }, signal)).rejects.toThrow('Host template sets');
  });

  it('reports hostEnabled only where a person has a level of their own', async () => {
    const { library } = setup();
    expect((await library.list(signal))[0]).not.toHaveProperty('hostEnabled');
  });
});

describe('scaffold settings api', () => {
  async function call(scope: 'host' | 'workspace', path: string, init?: RequestInit, library = setupOnce.library) {
    const api = createScaffoldSettingsApi(() => ({ library, scope, host: 'computer' }));
    const handler = api.start({} as never);
    return handler.fetch(new Request(`http://po.test${path}`, init));
  }
  const setupOnce = setup();
  /** Prepares, then removes with the baseline that answer carried, as the Settings dialog does. */
  async function remove(scope: 'host' | 'workspace', query: string, library = setupOnce.library) {
    const prepared = await call(scope, `/sets/removal?${query}`, undefined, library);
    if (!prepared.ok) return prepared;
    const { baseline } = (await prepared.json()) as { baseline: unknown };
    const sent = encodeURIComponent(JSON.stringify(baseline));
    return call(scope, `/sets?${query}&baseline=${sent}`, { method: 'DELETE' }, library);
  }

  it('lists, toggles and removes at its own scope, and answers bad requests plainly', async () => {
    await setupOnce.library.save(draft('workspace', 'notes'), signal);
    const listed = (await (await call('workspace', '/sets')).json()) as {
      scope: string;
      host?: string;
      personal?: boolean;
      sets: { id: string }[];
    };
    expect(listed).toMatchObject({ scope: 'workspace', host: 'computer' });
    expect(listed).not.toHaveProperty('personal');
    expect(listed.sets.map((set) => set.id)).toEqual(['docs', 'notes']);

    const toggled = await call('workspace', '/sets/enabled', {
      method: 'PUT',
      body: JSON.stringify({ id: 'docs', enabled: false }),
    });
    expect(((await toggled.json()) as { sets: { id: string; enabled: boolean }[] }).sets[0]).toMatchObject({
      enabled: false,
    });

    expect((await call('workspace', '/sets/enabled', { method: 'PUT', body: '{"id":1}' })).status).toBe(400);
    expect((await call('workspace', '/sets', { method: 'DELETE' })).status).toBe(400);
    expect((await remove('host', 'id=notes')).status).toBe(409);
    const removed = await remove('workspace', 'id=notes');
    expect(((await removed.json()) as { sets: unknown[] }).sets).toHaveLength(1);
    expect((await call('workspace', '/nope')).status).toBe(404);
  });

  it("changes the caller's own level from a host page, and only from there", async () => {
    const { library } = setup({ folders: () => ({ personal: PERSONAL }) });
    await library.save(draft('personal', 'mine'), signal);
    const listed = (await (await call('host', '/sets', undefined, library)).json()) as Record<string, unknown>;
    // No org folder for this caller: the page offers only their own level.
    expect(listed).toMatchObject({ scope: 'host', personal: true });
    expect(listed).not.toHaveProperty('host');

    const body = (scope: string) => ({ method: 'PUT', body: JSON.stringify({ id: 'docs', enabled: false, scope }) });
    expect((await call('host', '/sets/enabled', body('personal'), library)).status).toBe(200);
    expect((await call('workspace', '/sets/enabled', body('personal'), library)).status).toBe(400);
    expect((await call('host', '/sets/enabled', body('nobody'), library)).status).toBe(400);
    expect((await call('host', '/sets?id=mine&scope=workspace', { method: 'DELETE' }, library)).status).toBe(400);
    const removed = await remove('host', 'id=mine&scope=personal', library);
    expect(((await removed.json()) as { sets: { id: string }[] }).sets.map((set) => set.id)).toEqual(['docs']);
  });
});

describe('scaffold author namespace', () => {
  it('binds the approved snapshot and shows every exact file, the change lists and the impact', async () => {
    const { library } = setup();
    const approval = scaffoldAuthorApproval('computer', library, signal);
    expect(approval.save.requirement).toBe('human');
    expect(approval.remove.requirement).toBe('human');
    const input = { ...draft('host', 'notes', { 'extra.txt': '  exact\r\n😀\n' }), label: '  Notes  ' };
    // Whatever baseline the agent passes is replaced by the one taken now.
    const resolved = await approval.save.resolve!([{ ...input, baseline: { target: '/x', digest: 'y', impact: '' } }]);
    const prepared = await library.prepareSave(input, signal);
    expect(resolved).toEqual([{ ...prepared.draft, baseline: prepared.baseline }]);
    expect(prepared.baseline).toMatchObject({ target: `${HOST}/notes`, digest: 'absent' });
    const described = await approval.save.describe!(resolved[0]);
    const paths = Object.keys(prepared.draft.files).sort();
    expect(described).toMatchObject({
      source: 'Templates',
      title: 'Save the computer template set "notes"',
      details: [
        { label: 'Scope', value: 'computer' },
        { label: 'Set', value: 'notes' },
        { label: 'Adds', value: '1: boilerplate:doc' },
        { label: 'Changes', value: '+3 ~0 -0 files' },
        { label: 'Replaces saved set', value: 'No' },
        { label: 'Overrides', value: 'None' },
        { label: 'Active after save', value: 'Yes' },
        { label: 'Verification', value: 'Syntax-checked' },
      ],
    });
    expect(described.content).toContain(
      [
        `Added (3):${paths.map((file) => `\n  ${file}`).join('')}`,
        'Changed (0):',
        'Removed (0):',
        '',
        ...Object.entries(prepared.draft.files).map(([file, text]) => `=== ${file} ===\n${text}`),
      ].join('\n'),
    );
    // This draft has no examples, so the card says so and the set still saves.
    expect(described.content).toContain('No sample rendered');
    await library.save(resolved[0] as never, signal);
    expect(await library.readFiles({ scope: 'host', id: 'notes' }, signal)).toEqual(prepared.draft.files);
    // The card for the old snapshot can no longer be shown.
    await expect(approval.save.describe!(resolved[0])).rejects.toThrow('changed while its approval was prepared');
    const again = await approval.save.resolve!([draft('host', 'notes')]);
    expect((await approval.save.describe!(again[0])).details).toContainEqual({
      label: 'Replaces saved set',
      value: 'Yes',
    });
  });

  it('shows what a save overrides, what hides it, and a rendered sample when examples exist', async () => {
    const { library } = setup();
    const approval = scaffoldAuthorApproval('computer', library, signal);
    const describe = async (input: object) => approval.save.describe!((await approval.save.resolve!([input]))[0]);
    const withExample = YAML('docs').replace(
      'title: { type: string }',
      "title: { type: string, example: 'Weekly Sync' }",
    );
    const workspace = await describe(draft('workspace', 'docs', { 'scaffold.yaml': withExample }));
    expect(workspace.details).toEqual(
      expect.arrayContaining([
        { label: 'Overrides', value: 'builtin' },
        { label: 'Active after save', value: 'Yes' },
      ]),
    );
    expect(workspace.content).toContain('Sample of doc:\n--- README.md ---\n# Weekly Sync');
    await library.save(draft('workspace', 'docs'), signal);
    const host = await describe(draft('host', 'docs'));
    expect(host.details).toContainEqual({ label: 'Active after save', value: 'Hidden by workspace' });
  });

  it('keeps long removed paths complete in the content', async () => {
    const { library, put } = setup();
    // Drafts cap paths at 200 characters, but a set already on disk can hold longer ones.
    const long = `${'deep/'.repeat(70)}file.md`;
    await library.save(draft('host', 'notes'), signal);
    put(`${HOST}/notes/${long}`, 'x');
    const approval = scaffoldAuthorApproval('computer', library, signal);
    const described = await approval.save.describe!((await approval.save.resolve!([draft('host', 'notes')]))[0]);
    expect(long.length).toBeGreaterThan(300);
    expect(described.content).toContain(`Removed (1):\n  ${long}\n`);
    expect(described.details).toContainEqual({ label: 'Changes', value: '+0 ~0 -1 files' });
  });

  it('refuses invalid drafts and unavailable scopes before offering approval', async () => {
    const { library } = setup();
    const approval = scaffoldAuthorApproval('computer', library, signal);
    for (const input of [
      {},
      { ...draft('host', 'notes'), description: 'x'.repeat(401) },
      draft('host', 'notes', { '../outside': 'no' }),
      draft('host', 'notes', { 'scaffold.yaml': 'boilerplate: []' }),
      draft('host', 'notes', { 'scaffold.yaml': 'boilerplate: [{ name: doc, includes: [missing] }]' }),
      draft('personal', 'notes'),
    ]) {
      await expect(approval.save.resolve!([input])).rejects.toThrow();
      await expect(approval.save.describe!(input)).rejects.toThrow();
    }
    // A card without the bound snapshot is never shown.
    await expect(approval.save.describe!(draft('host', 'notes'))).rejects.toThrow('changed while');
    await expect(approval.remove.resolve!([{ scope: 'host', id: 'missing' }])).rejects.toThrow('There is no');
    await expect(approval.remove.resolve!([{}])).rejects.toThrow();
  });

  it('refuses oversized exact text, counting UTF-16 code units rather than characters', async () => {
    const { library } = setup();
    const approval = scaffoldAuthorApproval('computer', library, signal);
    const describe = async (input: object) => approval.save.describe!((await approval.save.resolve!([input]))[0]);
    // The sample goes first when it does not fit; the files themselves are never cut.
    const withoutSample = (content: string) => content.slice(0, content.indexOf('\n\nNo sample rendered'));
    const overhead = withoutSample((await describe(draft('host', 'notes', { 'large.txt': '' }))).content!).length;
    const boundary = draft('host', 'notes', { 'large.txt': 'x'.repeat(65_536 - overhead) });
    expect((await describe(boundary)).content).toHaveLength(65_536);
    await expect(describe(draft('host', 'notes', { 'large.txt': 'x'.repeat(65_537 - overhead) }))).rejects.toThrow(
      'Template approval content exceeds 65,536 UTF-16 code units. Split the set into smaller sets and save each.',
    );
    await expect(describe(draft('host', 'notes', { 'large.txt': '😀'.repeat(33_000) }))).rejects.toThrow('65,536');
  });

  it('refuses removal descriptions when a complete regular-file inventory is unavailable', async () => {
    const { library, put, link } = setup();
    const approval = scaffoldAuthorApproval('computer', library, signal);
    for (let index = 0; index < 201; index += 1) put(`${HOST}/many/file-${index}`, 'text');
    await expect(approval.remove.describe!({ scope: 'host', id: 'many' })).rejects.toThrow('inventory exceeds');
    link(`${HOST}/linked/secret`, '/outside');
    await expect(approval.remove.describe!({ scope: 'host', id: 'linked' })).rejects.toThrow('non-regular');
  });

  it('shows the complete existing removal inventory and scope without claiming recovery', async () => {
    const { library } = setup({ folders: () => ({ host: HOST, personal: PERSONAL }) });
    await library.save(draft('personal', 'notes', { 'nested/exact.txt': 'text' }), signal);
    const approval = scaffoldAuthorApproval('org', library, signal);
    const ref = { scope: 'personal', id: 'notes' };
    const [bound] = await approval.remove.resolve!([ref]);
    expect(bound).toEqual({ ...ref, baseline: (await library.prepareRemove(ref as never, signal)).baseline });
    expect(await approval.remove.describe!(bound)).toEqual({
      source: 'Templates',
      title: 'Remove a template set',
      summary: 'Delete the personal template set "notes" and its files.',
      details: [
        { label: 'Scope', value: 'personal' },
        { label: 'Set', value: 'notes' },
        { label: 'Files removed', value: '3' },
        { label: 'Active after remove', value: 'None' },
      ],
      content: 'Removed (3):\n  README.md.liquid\n  nested/exact.txt\n  scaffold.yaml',
    });
    const org = await approval.save.describe!((await approval.save.resolve!([draft('host', 'notes')]))[0]);
    expect(org.title).toBe('Save the org template set "notes"');
    expect(org.summary).toContain('every session in your org');
  });

  it('saves, reads and removes sets for its own session only', async () => {
    const { library } = setup();
    const namespace = createScaffoldAuthorNamespace({ sessionId: 's1', signal, library, assertAvailable: () => {} });
    expect(() => namespace.bind({ sessionId: 's2', signal, onDispose: () => {} } as never)).toThrow(
      'different session',
    );
    const members = namespace.bind({ sessionId: 's1', signal, onDispose: () => {} } as never) as Record<
      string,
      (input?: unknown) => Promise<unknown>
    >;
    await expect(members.save!(draft('host', 'notes'))).rejects.toThrow('[scaffold_changed_since_approval]');
    const [resolvedSave] = await namespace.approval!.save!.resolve!([draft('host', 'notes')]);
    await expect(members.save!(resolvedSave)).resolves.toMatchObject({
      sourceId: 'notes',
      targetSetId: 'notes',
      view: { id: 'notes', origin: 'host' },
    });
    await expect(members.read!({ scope: 'host', id: 'notes' })).resolves.toHaveProperty(['README.md.liquid']);
    await expect(members.list!()).resolves.toHaveLength(2);
    await expect(members.remove!({ scope: 'host', id: 'notes' })).rejects.toThrow('[scaffold_changed_since_approval]');
    const [resolvedRemove] = await namespace.approval!.remove!.resolve!([{ scope: 'host', id: 'notes' }]);
    await expect(members.remove!(resolvedRemove)).resolves.toBeNull();
    await expect(members.save!({ scope: 'host', id: 'x' })).rejects.toThrow('[scaffold_input_invalid]');
  });
});

describe('scaffold author skill', () => {
  it('documents a scaffold.yaml that saves and renders as written', async () => {
    const skill = await readFile(
      new URL('../../../src/prompts/codemode-how-to-scaffold-author/SKILL.md', import.meta.url),
      'utf8',
    );
    const yaml = /```yaml\n([\s\S]+?)```/u.exec(skill)?.[1];
    expect(yaml).toBeDefined();
    const { library, fs, files, confinedWrite, mkdir } = setup();
    mkdir(REPO);
    await library.save(
      {
        scope: 'workspace',
        id: 'meeting-notes',
        label: 'Meeting notes',
        description: '',
        files: { 'scaffold.yaml': yaml!, 'README.md.liquid': '# {{ title }}' },
      },
      signal,
    );
    const { source } = await library.open('meeting-notes', signal);
    const templates = createScaffoldTemplates({
      path: testPath,
      workspaceRoot: REPO,
      fs,
      confinedWrite,
      readTemplate: source.readTemplate,
    });
    const result = await templates.create(
      { boilerplate: 'meeting-notes', variables: { title: 'Weekly Sync', date: '2026-11-14' } },
      signal,
    );
    expect(result.createdFiles).toEqual(['notes/2026-11-14-weekly-sync/README.md']);
    expect(files.get(`${REPO}/notes/2026-11-14-weekly-sync/README.md`)).toBe('# Weekly Sync');
  });
});

it('translates scaffold approval chrome once and keeps approved files and IDs exact', async () => {
  const { library } = setup();
  let locale: string | undefined;
  const lang: PoLangService = {
    locales: () => ['zh-CN'],
    register: () => () => undefined,
    t: (language, key, fallback, vars) =>
      formatMessage(language === 'zh-CN' && key === 'scaffold.approval.saveTitle' ? '保存 {name}' : fallback, vars),
  };
  const bound = new Map<string, unknown>([
    [PO_PERSON_LOCALE_CONTRACT.name, { read: () => locale }],
    [PO_LANG_CONTRACT.name, lang],
  ]);
  const scope = { resolve: <T>(contract: { name: string }) => bound.get(contract.name) as T | undefined };
  const policy = scaffoldAuthorApproval('computer', library, signal, scope);
  const [input] = await policy.save.resolve!([draft('host', 'notes', { 'exact.txt': 'English stays exact\r\n' })]);
  const english = await policy.save.describe!(input);
  locale = 'zh-CN';
  const chinese = await policy.save.describe!(input);
  expect(chinese.title).toBe('保存 the computer template set "notes"');
  expect(chinese.content).toBe(english.content);
  expect(chinese.details?.[1].value).toBe('notes');
  locale = 'en';
  expect(await policy.save.describe!(input)).toEqual(english);
  expect(chinese.title).toContain('保存');
});

describe('Step 4: agent diagnostics, single-template overlay cards, and fenced locking', () => {
  it('classifies all 21 closed scaffold error codes with [<code>] message prefix', () => {
    expect(SCAFFOLD_ERROR_CODES).toHaveLength(21);
    for (const code of SCAFFOLD_ERROR_CODES) {
      const classified = classifyScaffoldError(Object.assign(new Error('detail'), { code }));
      expect(classified.code).toBe(code);
      expect(classified.message).toMatch(new RegExp(`^\\[${code}\\]`, 'u'));
    }
  });

  it('projects allowlisted agent status without exposing host paths or raw parser text', async () => {
    const { library, put, fs, confinedWrite } = setup();
    put(`${HOST}/broken-set/scaffold.yaml`, 'boilerplate: [not valid');
    put(`${HOST}/orphan-ext/scaffold.yaml`, 'extends: missing-base\nboilerplate:\n  - name: x\n    includes: [a.md]\n');
    put(`${HOST}/orphan-ext/a.md`, '# a');
    await library.setEnabled({ scope: 'host', id: 'orphan-ext', enabled: false }, signal);
    await library.setEnabled({ scope: 'host', id: 'docs', enabled: false }, signal);

    const ns = createScaffoldNamespace({
      path: testPath,
      sessionId: 's1',
      signal,
      library,
      fs,
      confinedWrite,
      workspaceRoot: REPO,
      assertAvailable: () => undefined,
    });
    const members = ns.bind({ sessionId: 's1', signal, onDispose: () => undefined } as never) as Record<
      string,
      (input?: unknown) => Promise<unknown>
    >;
    const allStatuses = (await members.list!({ status: true })) as {
      id: string;
      status: string;
      reasonCode: string;
      recoveryAction: string;
    }[];
    const serialized = JSON.stringify(allStatuses);
    expect(serialized).not.toContain(HOST);
    expect(serialized).not.toContain('not valid');
    expect(allStatuses.find((s) => s.id === 'broken-set')?.status).toBe('broken');
    expect(allStatuses.find((s) => s.id === 'orphan-ext')?.status).toBe('inert');
    expect(allStatuses.find((s) => s.id === 'docs')?.status).toBe('off');

    const missing = (await members.list!({ status: true, set: 'does-not-exist' })) as {
      id: string;
      status: string;
      reasonCode: string;
    }[];
    expect(missing).toEqual([
      expect.objectContaining({
        id: 'does-not-exist',
        status: 'not_registered_here',
        reasonCode: 'scaffold_set_unknown',
      }),
    ]);
  });

  it('extracts a single template into an overlay draft with bounded card and refuses binary or ambiguous templates', async () => {
    const { library, registry } = setup();
    registry.register(
      {
        id: 'multi',
        label: 'Multi',
        description: 'Multiple templates',
        readTemplate: async (file) => {
          if (file === 'scaffold.yaml') {
            return [
              'boilerplate:',
              '  - name: shared',
              '    description: Boilerplate shared',
              '    includes: [a.md]',
              '  - name: bin-tpl',
              '    description: Binary template',
              '    includes: [logo.bin]',
              'features:',
              '  - name: shared',
              '    description: Feature shared',
              '    includes: [b.md]',
            ].join('\n');
          }
          if (file === 'a.md') return '# A\n';
          if (file === 'b.md') return '# B\n';
          if (file === 'logo.bin') return new Uint8Array([0, 1, 2, 3]);
          return '';
        },
      },
      '@acme/multi',
    );
    const authorNs = createScaffoldAuthorNamespace({
      sessionId: 's1',
      signal,
      library,
      assertAvailable: () => undefined,
    });
    const members = authorNs.bind({ sessionId: 's1', signal, onDispose: () => undefined } as never) as Record<
      string,
      (input?: unknown) => Promise<unknown>
    >;

    // Ambiguous name without kind refuses with scaffold_ambiguous_template
    await expect(members.read!({ set: 'multi', template: 'shared' })).rejects.toThrow('[scaffold_ambiguous_template]');
    // Binary template refuses with scaffold_binary_unsupported
    await expect(members.read!({ set: 'multi', template: 'bin-tpl', kind: 'boilerplate' })).rejects.toThrow(
      '[scaffold_binary_unsupported]',
    );

    // Explicit kind extracts a single-template overlay draft and builds a bounded approval card
    const extracted = (await members.read!({ set: 'multi', template: 'shared', kind: 'boilerplate' })) as {
      set: string;
      kind: string;
      template: string;
      draft: Record<string, unknown>;
    };
    expect(extracted.set).toBe('multi');
    expect(extracted.kind).toBe('boilerplate');
    const [resolved] = await authorNs.approval!.save!.resolve!([extracted.draft]);
    const card = await authorNs.approval!.save!.describe!(resolved);
    expect(card.content!.length).toBeLessThanOrEqual(65_536);
    expect(card.details!.length).toBeLessThanOrEqual(12);
    for (const detail of card.details!) {
      expect(detail.value.length).toBeLessThanOrEqual(300);
    }
    expect(card.details).toEqual(
      expect.arrayContaining([
        { label: 'Extends', value: 'multi' },
        { label: 'Replaces', value: 'boilerplate:shared <- plugin/multi' },
      ]),
    );
  });

  it('rejects forbidden Liquid tags in folder and include target at parse time without sampleVariables', async () => {
    const { library } = setup();
    const badFolder = draft('host', 'bad-folder', {
      'scaffold.yaml': `label: Bad\ndescription: Bad\nboilerplate:\n  - name: doc\n    folder: "{% include 'secret' %}"\n    includes: [README.md]\n`,
      'README.md': '# hi',
    });
    await expect(library.prepareSave(badFolder, signal)).rejects.toThrow('forbidden');

    const badTarget = draft('host', 'bad-target', {
      'scaffold.yaml': `label: Bad\ndescription: Bad\nboilerplate:\n  - name: doc\n    includes:\n      - "README.md->{% render 'secret' %}.md"\n`,
      'README.md': '# hi',
    });
    await expect(library.prepareSave(badTarget, signal)).rejects.toThrow('forbidden');
  });

  it('fences paused lock-holders after stale takeover and preserves successor lock', async () => {
    const { fs } = setup();
    const authority = createLocalScaffoldAuthority({ path: testPath, fs, stateRoot: `${HOST}/.auth` });
    const lease1 = await authority.acquireLease({ domainKey: 'd1', keys: ['source:host:notes'], staleMs: 1 }, signal);
    // Wait briefly so lease1 becomes stale
    await new Promise((resolve) => setTimeout(resolve, 10));
    const lease2 = await authority.acquireLease({ domainKey: 'd1', keys: ['source:host:notes'], staleMs: 1 }, signal);
    expect(lease2.generation).toBeGreaterThan(lease1.generation);

    // Paused writer 1 cannot commit or release successor's lock
    await expect(
      authority.commitMutation(
        {
          domainKey: 'd1',
          keys: ['source:host:notes'],
          tenantKey: 'host:local',
          scope: 'host',
          sourceId: 'notes',
          leaseToken: lease1.leaseToken,
          expectedGeneration: lease1.generation,
          op: { kind: 'publish', contentDigest: 'abc', admit: true },
        },
        signal,
      ),
    ).rejects.toThrow('scaffold_locked');

    await authority.releaseLease(
      {
        domainKey: 'd1',
        keys: ['source:host:notes'],
        leaseToken: lease1.leaseToken,
        expectedGeneration: lease1.generation,
      },
      signal,
    );

    // Successor lease2 is still intact and commits cleanly
    const committed = await authority.commitMutation(
      {
        domainKey: 'd1',
        keys: ['source:host:notes'],
        tenantKey: 'host:local',
        scope: 'host',
        sourceId: 'notes',
        leaseToken: lease2.leaseToken,
        expectedGeneration: lease2.generation,
        op: { kind: 'publish', contentDigest: 'def', admit: true },
      },
      signal,
    );
    expect(committed.generation).toBeGreaterThan(lease2.generation);
  });
});
