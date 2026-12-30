import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createNodePlatform } from '@agimon-ai/po-host-node';
import { createWorkspaceRegistryAsync, writeWorkspaceMarkerAsync } from '@agimon-ai/po-host-node/workspaceRegistry';
import { afterEach, describe, expect, it } from 'vitest';

import {
  readAdmittedWorkspaceDeclarations,
  refreshRememberedWorkspaceDeclarations,
  repositoryCoordinationReview,
  repositoryReporting,
  resolveCoordinationMembers,
  resolveWorkspaceAdmission,
  workspaceSessionLaunch,
} from '../../src/builders/server/workspaceAdmission';
import { checkoutWorkspaceId } from '../../src/builders/server/workspaceCheckout';

const directories: string[] = [];

function temporary(): string {
  const directory = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'po-checkout-')));
  directories.push(directory);
  return directory;
}

function git(cwd: string, ...args: string[]): void {
  execFileSync('git', args, { cwd, stdio: 'ignore' });
}

function repository(root: string): void {
  fs.mkdirSync(root, { recursive: true });
  git(root, 'init', '-q', '-b', 'main');
  git(root, 'config', 'user.email', 'test@example.com');
  git(root, 'config', 'user.name', 'Test');
  fs.writeFileSync(path.join(root, 'file.txt'), 'one\n');
  git(root, 'add', 'file.txt');
  git(root, 'commit', '-q', '-m', 'init');
}

afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

describe('checkoutWorkspaceId', () => {
  it('accepts the workspace root, a subdirectory, and a worktree its git data names', async () => {
    const base = temporary();
    const root = path.join(base, 'repo');
    repository(root);
    fs.mkdirSync(path.join(root, 'packages', 'app'), { recursive: true });
    await writeWorkspaceMarkerAsync(root, 'ws');
    const worktree = path.join(base, 'worktrees', 'feature');
    git(root, 'worktree', 'add', '-q', '-b', 'feature', worktree);
    const records = [{ id: 'ws', root }];

    expect(await checkoutWorkspaceId(records, root)).toBe('ws');
    expect(await checkoutWorkspaceId(records, path.join(root, 'packages', 'app'))).toBe('ws');
    expect(await checkoutWorkspaceId(records, worktree)).toBe('ws');
  });

  it('accepts a preferred declared sibling in its root, subdirectory and worktree only', async () => {
    const base = temporary();
    const root = path.join(base, 'repo');
    repository(root);
    await writeWorkspaceMarkerAsync(root, 'owner');
    const worktree = path.join(base, 'feature');
    git(root, 'worktree', 'add', '-q', '-b', 'feature', worktree);
    fs.mkdirSync(path.join(root, 'src'));
    const records = [
      { id: 'first', root, declaration: 'First', repositoryId: 'owner' },
      { id: 'second', root, declaration: 'Second', repositoryId: 'owner' },
      { id: 'other', root: base, declaration: 'Other', repositoryId: 'unrelated' },
    ];
    expect(await checkoutWorkspaceId(records, root, 'second')).toBe('second');
    expect(await checkoutWorkspaceId(records, path.join(root, 'src'), 'second')).toBe('second');
    expect(await checkoutWorkspaceId(records, worktree, 'second')).toBe('second');
    expect(await checkoutWorkspaceId(records, worktree, 'other')).toBeUndefined();
    expect(await checkoutWorkspaceId(records, worktree)).toBe('first');
    expect(await checkoutWorkspaceId([...records, { id: 'plain', root }], root)).toBe('plain');
  });

  it('refuses an unrelated repository, a plain folder, and a workspace whose root is gone', async () => {
    const base = temporary();
    const root = path.join(base, 'repo');
    repository(root);
    await writeWorkspaceMarkerAsync(root, 'ws');
    const other = path.join(base, 'other');
    repository(other);
    const plain = path.join(base, 'plain');
    fs.mkdirSync(plain);

    expect(await checkoutWorkspaceId([{ id: 'ws', root }], other)).toBeUndefined();
    expect(await checkoutWorkspaceId([{ id: 'ws', root }], plain)).toBeUndefined();
    expect(await checkoutWorkspaceId([{ id: 'ws', root: path.join(base, 'moved-away') }], root)).toBeUndefined();
  });

  it('checks the canonical target, including when a symlink changes after discovery', async () => {
    const base = temporary();
    const root = path.join(base, 'repo');
    repository(root);
    const inside = path.join(root, 'inside');
    const outside = path.join(base, 'outside');
    fs.mkdirSync(inside);
    fs.mkdirSync(outside);
    const link = path.join(root, 'link');
    const alias = path.join(base, 'alias');
    const records = [{ id: 'ws', root }];
    fs.symlinkSync(inside, link, 'dir');
    fs.symlinkSync(inside, alias, 'dir');
    expect(await checkoutWorkspaceId(records, link)).toBe('ws');
    expect(await checkoutWorkspaceId(records, alias)).toBe('ws');

    fs.unlinkSync(link);
    fs.symlinkSync(outside, link, 'dir');
    // Session creation repeats this lookup, so a prior admitted selection is not trusted.
    expect(await checkoutWorkspaceId(records, link)).toBeUndefined();
    expect(await checkoutWorkspaceId(records, path.join(root, 'missing'))).toBeUndefined();
  });

  it('matches a recorded root without reading its marker', async () => {
    const base = temporary();
    const root = path.join(base, 'repo');
    repository(root);
    fs.mkdirSync(path.join(root, '.git', 'po-workspace-id'));

    expect(await checkoutWorkspaceId([{ id: 'ws', root }], root)).toBe('ws');
  });
});

describe('workspace admission policy and host instructions', () => {
  it('binds approval and clear to the reporting outcomes, including competing claims', () => {
    const root = '/repo';
    const platform = { id: 'platform', root, declaration: 'Platform', coordination: { root, members: ['build'] } };
    const build = { id: 'build', root, declaration: 'Build' };
    const docs = { id: 'docs', root, declaration: 'Docs' };
    const core = { id: 'core', root, declaration: 'Core' };
    const records = [platform, build, docs, core];
    const declarations = new Map([[root, { coordinator: 'Platform', members: ['Build', 'Docs'] }]]);
    const errors = new Map<string, string>();
    const available = new Set(records.map(({ id }) => id));
    const read = (snapshot: Parameters<typeof repositoryCoordinationReview>[0] = records) =>
      repositoryCoordinationReview(snapshot, platform, declarations, errors, available, 'host')!;
    const ready = read();
    expect(ready.permittedActions).toEqual({ approve: true, clear: true });
    expect(ready.approvePreview).toContainEqual({
      workspaceId: 'docs',
      status: 'active',
      coordinatorWorkspaceId: 'platform',
    });
    const overlap = read([...records.slice(0, 3), { ...core, coordination: { root, members: ['docs'] } }]);
    expect(overlap.clearPreview).toEqual(ready.clearPreview);
    expect(overlap.proposedMemberIds).toEqual(ready.proposedMemberIds);
    expect(overlap.approvePreview).toContainEqual({
      workspaceId: 'docs',
      status: 'suspended',
      coordinatorWorkspaceId: 'platform',
    });
    expect(overlap.reviewToken).not.toBe(ready.reviewToken);
    available.delete('docs');
    expect(read()).toMatchObject({
      unavailableWorkspaceIds: ['docs'],
      permittedActions: { approve: false, clear: true },
    });
    expect(read().reviewToken).not.toBe(ready.reviewToken);
    errors.set(root, 'Unreadable declaration');
    expect(read()).toMatchObject({
      unresolvedError: 'Unreadable declaration',
      permittedActions: { approve: false, clear: true },
    });
  });

  it('pins repository coordination to admitted IDs and the canonical root until the owner clears it', async () => {
    const root = temporary();
    const directory = temporary();
    const registry = await createWorkspaceRegistryAsync({ directory });
    const app = { id: 'app-id', declaration: 'App', root };
    const docs = { id: 'docs-id', declaration: 'Docs', root };
    const tools = { id: 'tools-id', declaration: 'Tools', root };
    const qa = { id: 'qa-id', declaration: 'QA', root };
    const unrelated = { id: 'foreign-id', declaration: 'Docs', root: temporary() };
    for (const record of [app, docs, tools, qa, unrelated]) await registry.add(record);
    const proposal = { coordinator: 'App', members: ['Docs', 'Tools', 'QA'] };
    const declarations = new Map([[root, proposal]]);
    const reporting = (records = registry.list()) => repositoryReporting(records, declarations, new Set());
    expect(reporting().size).toBe(0);
    expect(resolveCoordinationMembers(registry.list(), app, proposal)).toEqual({ members: [docs.id, tools.id, qa.id] });
    await registry.setCoordination(app.id, { root, members: [docs.id, tools.id, qa.id] });
    expect(reporting((await createWorkspaceRegistryAsync({ directory })).list())).toEqual(
      new Map([
        [docs.id, { workspaceId: app.id }],
        [tools.id, { workspaceId: app.id }],
        [qa.id, { workspaceId: app.id }],
      ]),
    );
    const drifted = repositoryReporting(registry.list(), declarations, new Set([root]));
    expect(drifted.get(docs.id)).toEqual({ workspaceId: app.id, suspended: true });
    expect(drifted.has(unrelated.id)).toBe(false);
    const moved = temporary();
    declarations.set(moved, proposal);
    expect(
      reporting(registry.list().map((record) => (record.root === root ? { ...record, root: moved } : record))).get(
        docs.id,
      ),
    ).toEqual({ workspaceId: app.id, suspended: true });
    await registry.remove(docs.id);
    const replacement = { ...docs, id: 'replacement-id' };
    await registry.add(replacement);
    expect(reporting().get(tools.id)).toEqual({ workspaceId: app.id, suspended: true });
    expect(reporting().has(replacement.id)).toBe(false);
    await registry.setCoordination(app.id, undefined);
    expect(reporting((await createWorkspaceRegistryAsync({ directory })).list()).size).toBe(0);
  });
  async function fixture() {
    const base = temporary();
    const root = path.join(base, 'repo');
    const homeDirectory = path.join(base, 'home');
    fs.mkdirSync(homeDirectory);
    repository(root);
    fs.mkdirSync(path.join(root, '.po'));
    fs.writeFileSync(
      path.join(root, '.po', 'config.yaml'),
      'workspaces:\n  - name: First\n    instructions: first policy\n  - name: Second\n    instructions: second policy\n',
    );
    const registry = await createWorkspaceRegistryAsync({ directory: base });
    const config = { files: createNodePlatform().env(root), homeDirectory, environment: {} };
    return { root, base, registry, config };
  }

  it('creates independent siblings, preserves saved edits on restore and retry, and renames root-only admission', async () => {
    const { root, registry, config } = await fixture();
    const first = await resolveWorkspaceAdmission([], root, { declaration: 'First' }, config);
    await registry.add(first.record);
    await writeWorkspaceMarkerAsync(root, first.record.id);
    const second = await resolveWorkspaceAdmission(registry.list(), root, { declaration: 'Second' }, config);
    await registry.add(second.record);
    expect(second.record.id).not.toBe(first.record.id);
    expect(second.record.repositoryId).toBe(first.record.id);
    expect(registry.list().map((record) => record.name)).toEqual(['First', 'Second']);
    await registry.setInstructions(second.record.id, 'saved edit');
    // Restoration and retry are record-addressed, not new config imports. Config may have changed or gone.
    fs.writeFileSync(path.join(root, '.po', 'config.yaml'), 'workspaces: []\n');
    for (const record of registry.list()) {
      const restored = await resolveWorkspaceAdmission(
        registry.list(),
        root,
        { declaration: record.declaration, workspaceId: record.id },
        config,
      );
      expect(restored.record).toEqual(record);
    }
    const joined = await resolveWorkspaceAdmission(registry.list(), root, { name: 'Renamed' }, config);
    expect(joined.record.id).toBe(first.record.id);
    expect(joined.record.name).toBe('Renamed');
    expect(joined.record.declaration).toBe('First');
    expect(registry.list()[1]?.name).toBe('Second');
    await expect(resolveWorkspaceAdmission(registry.list(), root, { declaration: 'Missing' }, config)).rejects.toThrow(
      'not declared in this folder',
    );
  });

  it('creates only selected workspaces from workspaces.yaml and preserves same-root sibling identity', async () => {
    const { root, registry, config } = await fixture();
    fs.writeFileSync(
      path.join(root, '.po', 'workspaces.yaml'),
      [
        'workspaces:',
        '  - name: Agiflow',
        '    path: .',
        '    alias: af',
        '    instructions: Agiflow policy',
        '    metadata: { projectId: agiflow }',
        '  - name: Unsendbox',
        '    path: .',
        '    instructions: Unsendbox policy',
        '  - name: Unselected',
        '',
      ].join('\n'),
    );
    const first = await resolveWorkspaceAdmission([], root, { declaration: 'Agiflow' }, config);
    await registry.add(first.record);
    await writeWorkspaceMarkerAsync(root, first.record.id);
    const second = await resolveWorkspaceAdmission(registry.list(), root, { declaration: 'Unsendbox' }, config);
    await registry.add(second.record);
    expect(first.record.root).toBe(root);
    expect(second.record.root).toBe(root);
    expect(second.record.id).not.toBe(first.record.id);
    expect(second.record.repositoryId).toBe(first.record.id);
    expect(first.record.instructions).toBe('Agiflow policy');
    expect(second.record.instructions).toBe('Unsendbox policy');
    expect(registry.list().map((record) => record.declaration)).toEqual(['Agiflow', 'Unsendbox']);
    expect(registry.list()).not.toContainEqual(expect.objectContaining({ declaration: 'Unselected' }));
    expect(first.record).not.toHaveProperty('metadata');
    await expect(resolveWorkspaceAdmission(registry.list(), root, { declaration: 'First' }, config)).rejects.toThrow(
      'not declared in this folder',
    );
    await registry.setInstructions(first.record.id, 'saved edit');
    const retried = await resolveWorkspaceAdmission(registry.list(), root, { declaration: 'Agiflow' }, config);
    expect(retried.record.id).toBe(first.record.id);
    expect(retried.record.instructions).toBe('saved edit');
  });

  it('accepts canonical same-root paths and refuses subfolders and other repositories', async () => {
    const { root, base, config } = await fixture();
    const file = path.join(root, '.po', 'workspaces.yaml');
    const subfolder = path.join(root, 'products', 'agiflow');
    const other = path.join(base, 'other');
    fs.mkdirSync(subfolder, { recursive: true });
    repository(other);
    const link = path.join(base, 'same-root');
    fs.symlinkSync(root, link, 'dir');
    fs.writeFileSync(file, `workspaces:\n  - name: Product\n    path: ${link}\n`);
    expect((await resolveWorkspaceAdmission([], root, { declaration: 'Product' }, config)).record.root).toBe(root);
    for (const target of ['products/agiflow', '../other']) {
      fs.writeFileSync(file, `workspaces:\n  - name: Product\n    path: ${target}\n`);
      await expect(resolveWorkspaceAdmission([], root, { declaration: 'Product' }, config)).rejects.toThrow(
        'subfolder and cross-repository paths are not supported',
      );
    }
    fs.writeFileSync(file, 'workspaces:\n  - name: Product\n    path: missing\n');
    await expect(resolveWorkspaceAdmission([], root, { declaration: 'Product' }, config)).rejects.toThrow();
  });

  it('revalidates admitted paths after YAML edits without rejecting unselected declarations', async () => {
    const { root, base, config } = await fixture();
    const file = path.join(root, '.po', 'workspaces.yaml');
    repository(path.join(base, 'other'));
    fs.writeFileSync(file, 'workspaces:\n  - name: Product\n    path: .\n    metadata: { project: original }\n');
    const { record } = await resolveWorkspaceAdmission([], root, { declaration: 'Product' }, config);
    expect((await readAdmittedWorkspaceDeclarations(config.files, root, [record])).declarations[0]?.metadata).toEqual({
      project: 'original',
    });
    fs.writeFileSync(file, 'workspaces:\n  - name: Product\n    path: ../other\n    metadata: { project: other }\n');
    await expect(readAdmittedWorkspaceDeclarations(config.files, root, [record])).rejects.toThrow(
      'declaration repository root',
    );
    fs.writeFileSync(file, 'workspaces:\n  - name: Product\n    path: .\n  - name: Unselected\n    path: ../other\n');
    await expect(readAdmittedWorkspaceDeclarations(config.files, root, [record])).resolves.toHaveProperty(
      'source',
      'workspaces.yaml',
    );
  });

  it('isolates invalid remembered roots, deduplicates siblings and never reads sandbox folders at startup', async () => {
    const { root, config } = await fixture();
    const malformed = path.join(temporary(), 'broken');
    fs.mkdirSync(path.join(malformed, '.po'), { recursive: true });
    fs.writeFileSync(path.join(malformed, '.po', 'workspaces.yaml'), 'not a workspace document');
    const reads: string[] = [];
    const notices: string[] = [];
    await refreshRememberedWorkspaceDeclarations(
      [
        { id: 'broken', root: malformed },
        { id: 'first', root },
        { id: 'second', root },
        { id: 'sandbox', root: '/must-not-read', sandbox: 'container' },
      ],
      async (directory) => {
        reads.push(directory);
        await readAdmittedWorkspaceDeclarations(config.files, directory, []);
      },
      (message) => notices.push(message),
    );
    expect(reads).toEqual([malformed, root]);
    expect(notices).toHaveLength(1);
    expect(notices[0]).toContain(malformed);
  });

  it('never falls back to legacy declarations for an empty or invalid new document', async () => {
    const { root, config } = await fixture();
    const file = path.join(root, '.po', 'workspaces.yaml');
    fs.writeFileSync(file, 'workspaces: []\n');
    await expect(resolveWorkspaceAdmission([], root, { declaration: 'First' }, config)).rejects.toThrow(
      'not declared in this folder',
    );
    fs.writeFileSync(file, 'workspaces: invalid\n');
    await expect(resolveWorkspaceAdmission([], root, { declaration: 'First' }, config)).rejects.toThrow(
      'must be an object containing a workspaces list',
    );
  });

  it('relocates all marker siblings with their policy, and not unrelated records', async () => {
    const { root, base, registry, config } = await fixture();
    const first = await resolveWorkspaceAdmission([], root, { declaration: 'First' }, config);
    await registry.add(first.record);
    await writeWorkspaceMarkerAsync(root, first.record.id);
    const second = await resolveWorkspaceAdmission(registry.list(), root, { declaration: 'Second' }, config);
    await registry.add(second.record);
    await registry.add({ id: 'unrelated', root, repositoryId: 'other' });
    const movedRoot = path.join(base, 'moved');
    fs.renameSync(root, movedRoot);
    const moved = await resolveWorkspaceAdmission(registry.list(), movedRoot, { declaration: 'Second' }, config);
    expect(moved.moved).toBe(true);
    expect(moved.record.id).toBe(second.record.id);
    expect(moved.siblings).toEqual([
      { ...first.record, root: movedRoot },
      { ...second.record, root: movedRoot },
    ]);
  });

  it('copies manual instructions, refuses sandboxed declarations, and propagates invalid config', async () => {
    const { root, registry, config } = await fixture();
    const manual = await resolveWorkspaceAdmission([], root, { name: 'Manual', instructions: 'manual policy' }, config);
    expect(manual.record.instructions).toBe('manual policy');
    const renamed = await resolveWorkspaceAdmission([manual.record], root, { name: 'Renamed' }, config);
    expect(renamed.record).toEqual({ ...manual.record, name: 'Renamed' });
    const joined = await resolveWorkspaceAdmission([renamed.record], root, {}, config);
    expect(joined.record).toEqual(renamed.record);
    await registry.add({ ...manual.record, sandbox: 'container' });
    await expect(resolveWorkspaceAdmission(registry.list(), root, { declaration: 'First' }, config)).rejects.toThrow(
      'sandboxed folder',
    );
    fs.writeFileSync(path.join(root, '.po', 'config.yaml'), 'workspaces: invalid\n');
    await expect(resolveWorkspaceAdmission([], root, { declaration: 'First' }, config)).rejects.toThrow();
  });

  it('keeps live host launch immutable, reads current instructions for revival once, clears and isolates siblings and children', async () => {
    const { root, registry, config } = await fixture();
    const first = await resolveWorkspaceAdmission([], root, { declaration: 'First' }, config);
    await registry.add(first.record);
    await writeWorkspaceMarkerAsync(root, first.record.id);
    const second = await resolveWorkspaceAdmission(registry.list(), root, { declaration: 'Second' }, config);
    await registry.add(second.record);
    const saved = { model: 'test', appendSystemPrompt: ['Be brief.'] };
    const running = workspaceSessionLaunch(saved, registry.list()[0]);
    await registry.setInstructions(first.record.id, 'edited instructions');
    const revived = workspaceSessionLaunch(saved, registry.list()[0]);
    expect(running).toEqual({ ...saved, appendSystemPrompt: ['Be brief.', 'Workspace instructions:\nfirst policy'] });
    expect(revived).toEqual({
      ...saved,
      appendSystemPrompt: ['Be brief.', 'Workspace instructions:\nedited instructions'],
    });
    expect(saved).toEqual({ model: 'test', appendSystemPrompt: ['Be brief.'] });
    expect(workspaceSessionLaunch(saved, registry.list()[1]).appendSystemPrompt).toContain(
      'Workspace instructions:\nsecond policy',
    );
    expect(workspaceSessionLaunch(saved, registry.list()[0], 'parent')).toBe(saved);
    await registry.setInstructions(first.record.id, undefined);
    expect(workspaceSessionLaunch(saved, registry.list()[0])).toBe(saved);
    expect(registry.list()[1]?.instructions).toBe('second policy');
  });
});
