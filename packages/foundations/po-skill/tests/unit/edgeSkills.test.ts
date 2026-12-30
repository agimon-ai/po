import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import type { PluginEntry } from '@agimon-ai/po-config/domains';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import { materializePluginEntries } from '@agimon-ai/po-domain/plugins';
import { createNodePlatform } from '@agimon-ai/po-host-node';
import { formatSkillsForPrompt as piFormatSkillsForPrompt, type Skill } from '@earendil-works/pi-coding-agent';
import { Effect, Exit, Path } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { SkillDiscoveryError } from '../../src/dataTypes/skillDiscoveryErrors';
import {
  DeferredSkillLoader,
  buildPromptWithDeferredSkills,
  expandDeferredSkillCommand,
} from '../../src/services/deferredSkills/index.edge';
import { formatSkillsForPrompt } from '../../src/services/serverInventory/catalog';
import { discoverServerSkills as discover } from '../../src/services/serverInventory/index.edge';

const discoverServerSkills = (...args: Parameters<typeof discover>) =>
  Effect.runPromise(discover(...args).pipe(Effect.provide(Path.layer)));

// Under vitest the package entry resolves to po-domain's Node materializer, which would try a git
// clone. The Worker build swaps in the edge twin, which refuses unpinned sources.
// Keep the fixture offline and observe the authority passed to the materializer.
vi.mock('@agimon-ai/po-domain/plugins', async () => {
  const { isRemotePluginSource } = await import('@agimon-ai/po-config/domains');
  return {
    materializePluginEntries: vi.fn(async (entries: readonly PluginEntry[]) =>
      entries.map((entry) => {
        if (entry.source && isRemotePluginSource(entry.source)) {
          throw new Error(`Remote plugin ${entry.name ?? entry.directory} cannot be installed on the edge.`);
        }
        return entry;
      }),
    ),
  };
});

const temporaryDirectories: string[] = [];
afterEach(async () => {
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })));
});

async function writeSkill(directory: string, name: string, extra = ''): Promise<string> {
  await mkdir(directory, { recursive: true });
  const filePath = path.join(directory, 'SKILL.md');
  await writeFile(
    filePath,
    `---\nname: ${name}\ndescription: ${name} skill\n${extra}---\n# ${name}\n\nBody of ${name}.\n`,
  );
  return filePath;
}

async function fixture(): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'po-edge-skills-'));
  temporaryDirectories.push(root);
  await mkdir(path.join(root, '.po'), { recursive: true });
  await writeFile(
    path.join(root, '.po', 'domains.yaml'),
    [
      'plugins:',
      '  entries:',
      '    writing: plugins/writing',
      '    remote:',
      '      source: url',
      '      url: owner/repo',
      '      ref: main',
      'domains:',
      '  writing:',
      '    plugins: [writing]',
      '  cloud:',
      '    plugins: [remote]',
      '  lean:',
      '    sharedSkills: false',
      '',
    ].join('\n'),
  );
  const plugin = path.join(root, 'plugins', 'writing');
  await mkdir(path.join(plugin, '.claude-plugin'), { recursive: true });
  await writeFile(path.join(plugin, '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'writing' }));
  await writeSkill(path.join(plugin, 'skills', 'outline'), 'outline');
  await writeSkill(
    path.join(plugin, 'skills', 'nested', 'hidden-model'),
    'hidden-model',
    'disable-model-invocation: true\n',
  );
  // Skipped like Pi: dot directories and node_modules.
  await writeSkill(path.join(plugin, 'skills', '.draft'), 'draft');
  await writeSkill(path.join(plugin, 'skills', 'node_modules', 'dep'), 'dep');
  await writeSkill(path.join(root, '.claude', 'skills', 'shared'), 'shared');
  await writeSkill(path.join(root, '.po', 'skills', 'house-style'), 'house-style');
  await writeSkill(path.join(root, '.po', 'skills', 'Bad_Name'), 'Bad_Name');
  // A skill with no description is dropped with a diagnostic.
  await mkdir(path.join(root, '.po', 'skills', 'undescribed'), { recursive: true });
  await writeFile(path.join(root, '.po', 'skills', 'undescribed', 'SKILL.md'), '---\nname: undescribed\n---\nbody\n');
  // A cycle through a symbolic link ends instead of recursing forever.
  await symlink(path.join(root, '.po', 'skills'), path.join(root, '.po', 'skills', 'loop'));
  return root;
}

function execution(root: string): PoHeadlessExecutionContext {
  return {
    cwd: root,
    repoRoot: root,
    configHomeDirectory: path.join(root, 'home'),
    environment: {},
  } as unknown as PoHeadlessExecutionContext;
}

describe('edge skill discovery', () => {
  it('admits standalone plugin skills without a named domain and withdraws disabled ones', async () => {
    const root = await fixture();
    const file = path.join(root, '.po', 'domains.yaml');
    await writeFile(file, 'plugins:\n  entries:\n    writing: plugins/writing\n  standalone: [writing]\n');
    const fs = createNodePlatform().env(root);
    const readOrigin = async () => 'https://po.test';
    const first = await discoverServerSkills(execution(root), fs, new AbortController().signal, undefined, readOrigin);
    expect(materializePluginEntries).toHaveBeenCalledWith(
      expect.arrayContaining([expect.objectContaining({ name: 'writing' })]),
      expect.objectContaining({ readOrigin }),
    );
    expect(first.inventory.skills.map((skill) => skill.name)).toContain('outline');
    expect(
      first.groups.find((group) => group.skills.some((skill) => skill.name === 'outline'))?.domains,
    ).toBeUndefined();
    await writeFile(
      file,
      'plugins:\n  entries:\n    writing: plugins/writing\n  standalone: [writing]\n  disabled: [writing]\n',
    );
    const disabled = await discoverServerSkills(execution(root), fs, new AbortController().signal);
    expect(disabled.inventory.skills.map((skill) => skill.name)).not.toContain('outline');
  });
  it('finds plugin, shared and repository skills and reports a remote plugin per domain', async () => {
    const root = await fixture();
    const fs = createNodePlatform().env(root);
    const read = vi.spyOn(fs, 'readTextFile');
    const result = await discoverServerSkills(execution(root), fs, new AbortController().signal);
    expect(read.mock.calls.filter(([file]) => file === path.join(root, '.po', 'domains.yaml'))).toHaveLength(1);
    const names = result.inventory.skills.map((skill) => skill.name).sort();
    expect(names).toEqual(['Bad_Name', 'hidden-model', 'house-style', 'outline', 'shared']);

    const owners = (name: string) =>
      result.groups.filter((group) => group.skills.some((skill) => skill.name === name)).map((group) => group.domains);
    expect(owners('outline')).toEqual([['writing']]);
    expect(owners('shared')).toEqual([['cloud', 'writing']]);
    expect(owners('house-style')).toEqual([undefined]);
    expect(result.mcpGroups).toEqual(result.groups);

    const diagnostics = result.inventory.diagnostics;
    expect(diagnostics.some((entry) => entry.startsWith("Domain 'cloud':") && entry.includes('edge'))).toBe(true);
    expect(diagnostics.some((entry) => entry.includes('Bad_Name') && entry.includes('invalid characters'))).toBe(true);
    expect(
      diagnostics.some((entry) => entry.includes('undescribed') && entry.includes('description is required')),
    ).toBe(true);

    // The catalog lists the active selection, which on the edge is the repository's own skills.
    expect(result.catalog).toBe(
      piFormatSkillsForPrompt(result.inventory.skills.filter((skill) => skill.filePath.includes('/.po/skills/'))),
    );
    expect(result.catalog).toContain('house-style');
    expect(result.catalog).not.toContain('outline');
  });

  it('reports an empty catalog when nothing is found and honours an aborted signal', async () => {
    const root = await mkdtemp(path.join(tmpdir(), 'po-edge-skills-empty-'));
    temporaryDirectories.push(root);
    const fs = createNodePlatform().env(root);
    const result = await discoverServerSkills(execution(root), fs, new AbortController().signal);
    expect(result).toMatchObject({ groups: [], mcpGroups: [], catalog: '(no discovered skills)' });

    const controller = new AbortController();
    controller.abort();
    await expect(discoverServerSkills(execution(root), fs, controller.signal)).rejects.toThrow();
  });

  it('expands /skill:name through the session file system', async () => {
    const root = await fixture();
    const fs = createNodePlatform().env(root);
    const { inventory } = await discoverServerSkills(execution(root), fs, new AbortController().signal);
    const outline = inventory.skills.find((skill) => skill.name === 'outline')!;
    const block = `<skill name="outline" location="${outline.filePath}">\nReferences are relative to ${outline.baseDir}.\n\n# outline\n\nBody of outline.\n</skill>`;

    expect(await expandDeferredSkillCommand('/skill:outline', inventory.skills, fs)).toBe(block);
    expect(await expandDeferredSkillCommand('/skill:outline tighten it', inventory.skills, fs)).toBe(
      `${block}\n\ntighten it`,
    );
    expect(await expandDeferredSkillCommand('/skill:missing', inventory.skills, fs)).toBe('/skill:missing');
    expect(await expandDeferredSkillCommand('hello', inventory.skills, fs)).toBe('hello');
    expect(await expandDeferredSkillCommand('/skill:outline', inventory.skills)).toBe('/skill:outline');
    const gone = { ...outline, filePath: path.join(root, 'gone', 'SKILL.md') };
    expect(await expandDeferredSkillCommand('/skill:outline', [gone], fs)).toBe('/skill:outline');
  });
});

describe('edge skill helpers', () => {
  it('formats skills exactly as Pi does', () => {
    const skills = [
      { name: 'one', description: `Tom's <b>&"x"`, filePath: '/a/one/SKILL.md', disableModelInvocation: false },
      { name: 'two', description: 'hidden', filePath: '/a/two/SKILL.md', disableModelInvocation: true },
    ] as Skill[];
    for (const tool of ['read', 'bash', 'indirect'] as const) {
      expect(formatSkillsForPrompt(skills, tool)).toBe(piFormatSkillsForPrompt(skills, tool));
    }
    expect(formatSkillsForPrompt([skills[1]!])).toBe('');
  });

  it('loads once per generation and refuses sibling roots and escaping links', async () => {
    const cwd = await fixture();
    const other = await fixture();
    const outside = await writeSkill(path.join(other, 'secret'), 'secret');
    const directory = path.join(cwd, 'extra');
    const file = await writeSkill(path.join(directory, 'local'), 'local');
    await symlink(path.dirname(outside), path.join(directory, 'link'));
    const fs = createNodePlatform().env(cwd);
    const read = vi.spyOn(fs, 'readTextFile');
    const loader = new DeferredSkillLoader({
      cwd,
      fs,
      invocation: { runExit: Effect.runPromiseExit },
      skillPaths: ['extra', file, outside, path.relative(cwd, outside), 'extra/link'],
    });
    expect(loader.start()).toBe(loader.ready());
    const first = await loader.ready();
    expect(first.skills.map((skill) => skill.name)).toEqual(['local']);
    expect(first.diagnostics.filter((item) => item.includes('outside skill scope'))).toHaveLength(3);
    expect(read.mock.calls.some(([file]) => file.includes('/link/') || file === outside)).toBe(false);
    await writeSkill(path.dirname(file), 'updated');
    expect(await loader.ready()).toBe(first);
    loader.invalidate();
    expect((await loader.ready()).skills.map((skill) => skill.name)).toEqual(['updated']);
    const explicit = new DeferredSkillLoader({
      cwd,
      fs,
      invocation: { runExit: Effect.runPromiseExit },
      skillPaths: [file],
    });
    expect((await explicit.ready()).skills.map((skill) => skill.name)).toEqual(['updated']);
    const result = await discoverServerSkills(
      { ...execution(cwd), environment: { PO_SKILL_DIRS: ['extra', outside].join(path.delimiter) } },
      fs,
      new AbortController().signal,
    );
    expect(result.catalog).toContain('updated');
    expect(result.catalog).not.toContain('secret');
  });

  it('does not read after cancellation or without the session filesystem', async () => {
    const cwd = await fixture();
    const fs = createNodePlatform().env(cwd);
    const read = vi.spyOn(fs, 'canonicalPath');
    const loader = new DeferredSkillLoader({
      cwd,
      fs,
      invocation: { runExit: Effect.runPromiseExit },
      skillPaths: ['.po/skills'],
      signal: AbortSignal.abort(new Error('cancelled')),
    });
    expect((await loader.ready()).diagnostics).toEqual([cwd + ': cancelled']);
    expect(read).not.toHaveBeenCalled();
    const snapshot = await new DeferredSkillLoader({
      cwd,
      invocation: { runExit: Effect.runPromiseExit },
      skillPaths: ['.po/skills'],
    }).ready();
    expect(snapshot.skills).toEqual([]);
    expect(snapshot.diagnostics[0]).toContain('Session filesystem required');
  });

  it('supports injected loaders and appends the prompt list', async () => {
    const loader = new DeferredSkillLoader({
      cwd: '/repo',
      invocation: { runExit: Effect.runPromiseExit },
      skillPaths: ['/repo/skills'],
      load: () => ({ skills: [], diagnostics: [{ message: 'empty' }, { path: '/x', message: 'bad' }] }),
    });
    expect((await loader.ready()).diagnostics).toEqual(['/repo: empty', '/x: bad']);
    const failing = new DeferredSkillLoader({
      cwd: '/repo',
      invocation: { runExit: Effect.runPromiseExit },
      skillPaths: [],
      agentDir: '/agent',
      load: (options) => {
        throw new Error(`cannot read ${options.agentDir}`);
      },
    });
    expect((await failing.ready()).diagnostics).toEqual(['/repo: cannot read /agent']);

    const skill = { name: 'one', description: 'One', filePath: '/s/SKILL.md', disableModelInvocation: false } as Skill;
    expect(buildPromptWithDeferredSkills('base', { cwd: '/repo' }, [])).toBe('base');
    expect(buildPromptWithDeferredSkills('base', { cwd: '/repo', selectedTools: ['bash'] }, [skill])).toBe('base');
    expect(buildPromptWithDeferredSkills('base', { cwd: '/repo' }, [skill])).toBe(
      `base${piFormatSkillsForPrompt([skill])}`,
    );
  });

  it('requires an invocation, respects schedule, and reports runtime exit and non-Error failures', async () => {
    expect(() => new DeferredSkillLoader({ cwd: '/repo', skillPaths: [] }).start()).toThrow(
      'Deferred skill loader requires an admitted runtime invocation.',
    );

    const empty = new DeferredSkillLoader({
      cwd: '/repo',
      invocation: { runExit: Effect.runPromiseExit },
      skillPaths: [],
    });
    await expect(empty.ready()).resolves.toEqual({ skills: [], diagnostics: [] });

    let scheduled: (() => void) | undefined;
    const load = vi.fn(() => ({ skills: [], diagnostics: [] }));
    const deferred = new DeferredSkillLoader({
      cwd: '/repo',
      invocation: { runExit: Effect.runPromiseExit },
      skillPaths: [],
      schedule: (run) => (scheduled = run),
      load,
    });
    const pending = deferred.start();
    await Promise.resolve();
    expect(load).not.toHaveBeenCalled();
    scheduled?.();
    await expect(pending).resolves.toEqual({ skills: [], diagnostics: [] });
    expect(load).toHaveBeenCalledTimes(1);

    const scheduleThrow = new DeferredSkillLoader({
      cwd: '/repo',
      invocation: { runExit: Effect.runPromiseExit },
      skillPaths: [],
      schedule: () => {
        throw 'schedule string error';
      },
      load,
    });
    await expect(scheduleThrow.ready()).resolves.toEqual({
      skills: [],
      diagnostics: ['/repo: schedule string error'],
    });

    const loadThrowString = new DeferredSkillLoader({
      cwd: '/repo',
      invocation: { runExit: Effect.runPromiseExit },
      skillPaths: [],
      load: () => {
        throw 'load string error';
      },
    });
    await expect(loadThrowString.ready()).resolves.toEqual({
      skills: [],
      diagnostics: ['/repo: load string error'],
    });

    const preAbortedFailed = new DeferredSkillLoader({
      cwd: '/repo',
      invocation: { runExit: async () => Exit.die(new SkillDiscoveryError({ message: 'ignored', cause: undefined })) },
      skillPaths: [],
      signal: AbortSignal.abort(new Error('pre-aborted')),
    });
    await expect(preAbortedFailed.ready()).resolves.toEqual({
      skills: [],
      diagnostics: ['/repo: pre-aborted'],
    });

    const failedExit = new DeferredSkillLoader({
      cwd: '/repo',
      invocation: {
        runExit: async () => Exit.die(new SkillDiscoveryError({ message: 'exit failure', cause: undefined })),
      },
      skillPaths: [],
    });
    await expect(failedExit.ready()).resolves.toEqual({
      skills: [],
      diagnostics: ['/repo: exit failure'],
    });

    const controller = new AbortController();
    const abortedDuringRun = new DeferredSkillLoader({
      cwd: '/repo',
      invocation: {
        runExit: async () => {
          controller.abort(new Error('aborted mid-run'));
          return Exit.die(new SkillDiscoveryError({ message: 'ignored', cause: undefined }));
        },
      },
      skillPaths: [],
      signal: controller.signal,
    });
    await expect(abortedDuringRun.ready()).resolves.toEqual({
      skills: [],
      diagnostics: ['/repo: aborted mid-run'],
    });
  });
});
