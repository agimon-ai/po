import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { WorkerThreads } from '@agimon-ai/po-contract';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import * as domainResources from '@agimon-ai/po-domain/resources';
import { createNodePlatform, createNodePlatformLayer } from '@agimon-ai/po-host-node';
import { Deferred, Effect, Fiber, Path } from 'effect';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { discoverServerSkills as discover } from '../../src/services/serverInventory';
import { inventoryDiscovery } from '../../src/services/serverInventory/shared';

const workerThreads = Effect.runSync(Effect.provide(WorkerThreads, createNodePlatformLayer()));
const discoverServerSkills = (
  execution: Parameters<typeof discover>[0],
  fs: Parameters<typeof discover>[1],
  signal: Parameters<typeof discover>[2],
  discovery?: Parameters<typeof discover>[3],
  readOrigin?: Parameters<typeof discover>[4],
) =>
  Effect.runPromise(
    discover(execution, fs, signal, discovery, readOrigin, workerThreads).pipe(Effect.provide(Path.layer)),
  );

const temporaryDirectories: string[] = [];
afterEach(async () => {
  vi.restoreAllMocks();
  await Promise.all(temporaryDirectories.splice(0).map((directory) => rm(directory, { force: true, recursive: true })));
});

async function writeSkill(directory: string, name: string): Promise<void> {
  await mkdir(directory, { recursive: true });
  await writeFile(path.join(directory, 'SKILL.md'), `---\nname: ${name}\ndescription: ${name}\n---\n# ${name}\n`);
}

async function writePlugin(repoRoot: string, name: string, skill: string, packageName?: string): Promise<void> {
  const pluginRoot = path.join(repoRoot, 'plugins', name);
  await writeSkill(path.join(pluginRoot, 'skills', skill), skill);
  await mkdir(path.join(pluginRoot, '.claude-plugin'), { recursive: true });
  await writeFile(
    path.join(pluginRoot, '.claude-plugin', 'plugin.json'),
    JSON.stringify({ name, version: '0.1.0', description: name }),
  );
  if (packageName) await writeFile(path.join(pluginRoot, 'package.json'), JSON.stringify({ name: packageName }));
}

async function repository(domainsYaml: string): Promise<string> {
  const root = await mkdtemp(path.join(tmpdir(), 'po-server-inventory-'));
  temporaryDirectories.push(root);
  await mkdir(path.join(root, '.po'), { recursive: true });
  await writeFile(path.join(root, '.po', 'domains.yaml'), domainsYaml);
  return root;
}

function execution(root: string): PoHeadlessExecutionContext {
  // Home sits beside the repository: Po's home is `<HOME>/.po`, which must not be the repository's `.po`.
  return {
    cwd: root,
    repoRoot: root,
    environment: { HOME: path.join(root, 'home') },
  } as unknown as PoHeadlessExecutionContext;
}

const localFs = createNodePlatform().env(tmpdir());
const signal = (): AbortSignal => new AbortController().signal;

describe('discoverServerSkills', () => {
  it('invalidates all selections only for the refreshed filesystem', async () => {
    const a = createNodePlatform().env(tmpdir());
    const b = createNodePlatform().env(tmpdir());
    const scan = (fs: typeof a, catalog: string, refresh = false) =>
      Effect.runPromise(
        inventoryDiscovery(fs, ['inventory', refresh ? 'other' : 'same', 1], 1, true, refresh, signal(), () =>
          Effect.succeed({ catalog, inventory: { skills: [], diagnostics: [] }, groups: [], mcpGroups: [] }),
        ),
      );
    await scan(a, 'a');
    await scan(b, 'b');
    await scan(a, 'refresh', true);
    expect((await scan(a, 'new')).catalog).toBe('new');
    expect((await scan(b, 'unexpected')).catalog).toBe('b');
  });

  it('keeps refresh isolated when an older scan finishes after its replacement', async () => {
    const filesystem = createNodePlatform().env(tmpdir());
    const snapshot = (catalog: string) => ({
      catalog,
      inventory: { skills: [], diagnostics: [] },
      groups: [],
      mcpGroups: [],
    });
    await Effect.runPromise(
      Effect.scoped(
        Effect.gen(function* () {
          const started = yield* Deferred.make<void>();
          const finish = yield* Deferred.make<void>();
          const scan = (refresh: boolean, work: Effect.Effect<ReturnType<typeof snapshot>>) =>
            inventoryDiscovery(filesystem, ['inventory', 1], 1, true, refresh, signal(), () => work);
          const pending = yield* Effect.forkScoped(
            scan(
              false,
              Effect.gen(function* () {
                yield* Deferred.succeed(started, undefined);
                yield* Deferred.await(finish);
                return snapshot('old');
              }),
            ),
          );
          yield* Deferred.await(started);
          expect((yield* scan(true, Effect.succeed(snapshot('refresh')))).catalog).toBe('refresh');
          expect((yield* scan(false, Effect.succeed(snapshot('new')))).catalog).toBe('new');
          yield* Deferred.succeed(finish, undefined);
          expect((yield* Fiber.join(pending)).catalog).toBe('old');
          expect((yield* scan(false, Effect.succeed(snapshot('unexpected')))).catalog).toBe('new');
        }),
      ),
    );
  });

  it('bounds independent MCP manifest reads at four', async () => {
    const names = Array.from({ length: 9 }, (_, index) => 'tool' + index);
    const root = await repository(
      'plugins:\n  roots: [plugins]\ndomains:\n  all:\n    plugins: [' + names.join(', ') + ']\n',
    );
    for (const name of names) await writePlugin(root, name, name);
    const filesystem = createNodePlatform().env(root);
    const read = filesystem.readTextFile.bind(filesystem);
    let active = 0;
    let peak = 0;
    vi.spyOn(filesystem, 'readTextFile').mockImplementation(async (file, context) => {
      if (path.basename(file) !== 'package.json') return read(file, context);
      peak = Math.max(peak, ++active);
      try {
        await new Promise<void>((resolve) => setImmediate(resolve));
        return await read(file, context);
      } finally {
        active--;
      }
    });
    const result = await discoverServerSkills(execution(root), filesystem, signal());
    expect(peak).toBe(4);
    expect(active).toBe(0);
    expect(result.mcpGroups).toHaveLength(names.length);
  });

  it('never reads host files for marketplace authority', async () => {
    const root = await repository('domains: {}');
    const filesystem = createNodePlatform().env(root);
    const read = vi.spyOn(filesystem, 'readTextFile');
    const homeDirectory = path.join(root, 'home');
    const file = path.join(homeDirectory, '.po', 'config.yaml');
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, 'invalid: [');
    await discoverServerSkills(execution(root), filesystem, signal());
    expect(read.mock.calls.map(([file]) => path.basename(file))).not.toContain('config.yaml');
  });

  it('reuses matching plugin paths only within one discovery and never reads agents', async () => {
    const root = await repository(
      'plugins:\n  roots: [plugins]\ndomains:\n  alpha:\n    plugins: [writing]\n  beta:\n    plugins: [writing]\n',
    );
    await writePlugin(root, 'writing', 'outline');
    const plugin = path.join(root, 'plugins', 'writing');
    await mkdir(path.join(plugin, 'agents'), { recursive: true });
    await writeFile(path.join(plugin, 'agents', 'invalid.md'), 'not frontmatter');
    await mkdir(path.join(root, '.po', 'skills'), { recursive: true });
    const collect = vi.spyOn(domainResources, 'collectResources');
    const first = await discoverServerSkills(execution(root), localFs, signal());
    expect(collect).toHaveBeenCalledTimes(1);
    expect(collect).toHaveBeenCalledWith(
      root,
      expect.any(Array),
      expect.objectContaining({ discoverAgents: false, fs: localFs }),
    );
    expect(first.inventory.diagnostics).toEqual([]);
    expect(first.groups).toEqual([
      {
        domains: ['alpha', 'beta'],
        plugins: ['writing'],
        skills: [expect.objectContaining({ name: 'outline' })],
      },
    ]);
    first.groups[0]!.skills[0]!.description = 'mutated by caller';
    await writeSkill(path.join(plugin, 'skills', 'added'), 'added');
    const second = await discoverServerSkills(execution(root), localFs, signal());
    expect(collect).toHaveBeenCalledTimes(2);
    expect(second.groups.flatMap((group) => group.skills.map((skill) => skill.name)).sort()).toEqual([
      'added',
      'outline',
    ]);
    expect(second.inventory.skills.find((skill) => skill.name === 'outline')?.description).toBe('outline');
    await rm(path.join(plugin, 'skills', 'outline'), { recursive: true });
    const third = await discoverServerSkills(execution(root), localFs, signal());
    expect(third.groups[0]?.skills.map((skill) => skill.name)).toEqual(['added']);
  });

  it('reads the catalog once per discovery and respects updated shared-skill gates', async () => {
    const root = await repository(
      'plugins:\n  roots: [plugins]\n\ndomains:\n  writing:\n    plugins: [writing]\n  lean:\n    sharedSkills: false\n',
    );
    await writePlugin(root, 'writing', 'outline');
    await writeSkill(path.join(root, '.claude', 'skills', 'vibe-lint'), 'vibe-lint');

    const config = path.join(root, '.po', 'domains.yaml');
    const read = vi.spyOn(localFs, 'readTextFile');
    const { groups } = await discoverServerSkills(execution(root), localFs, signal());
    expect(read.mock.calls.filter(([file]) => file === config)).toHaveLength(1);
    const owners = (name: string) =>
      groups.filter((group) => group.skills.some((skill) => skill.name === name)).map((group) => group.domains);

    // The single shared registration carries its any-of admission gate.
    expect(owners('vibe-lint')).toEqual([['writing']]);
    expect(owners('outline')).toEqual([['writing']]);

    await writeFile(config, 'domains:\n  lean: {}\naliases:\n  alias: [lean]\n');
    const next = await discoverServerSkills(execution(root), localFs, signal());
    expect(read.mock.calls.filter(([file]) => file === config)).toHaveLength(2);
    expect(next.groups).toEqual([
      { domains: ['alias', 'lean'], skills: [expect.objectContaining({ name: 'vibe-lint' })] },
    ]);
  });

  it('merges shared admission once and keeps the global same-name loader ceiling', async () => {
    const root = await repository(
      'plugins:\n  roots: [plugins]\ndomains:\n  alpha:\n    plugins: [writing]\n  beta: {}\n  lean:\n    sharedSkills: false\n',
    );
    await writePlugin(root, 'writing', 'outline');
    await writeSkill(path.join(root, '.claude', 'skills', 'outline'), 'outline');
    await writeSkill(path.join(root, '.claude', 'skills', 'shared'), 'shared');

    const { groups, mcpGroups } = await discoverServerSkills(execution(root), localFs, signal());
    expect(groups).toEqual([
      { domains: ['alpha'], plugins: ['writing'], skills: [expect.objectContaining({ name: 'outline' })] },
      { domains: ['alpha', 'beta'], skills: [expect.objectContaining({ name: 'shared' })] },
    ]);
    // Session-only plugin activation never broadens remote access.
    expect(mcpGroups).toEqual(groups.map(({ plugins: _plugins, ...group }) => group));
    // No selection-aware shared fallback: only the plugin outline survives Pi loading.
    expect(groups[0]?.skills[0]?.filePath).toContain(path.join('plugins', 'writing'));
  });

  it('drops the gate when the same loaded path has repository and domain admission', async () => {
    const root = await repository('plugins:\n  entries:\n    local: .po\ndomains:\n  writing:\n    plugins: [local]\n');
    await mkdir(path.join(root, '.po', '.claude-plugin'), { recursive: true });
    await writeFile(path.join(root, '.po', '.claude-plugin', 'plugin.json'), JSON.stringify({ name: 'local' }));
    await writeSkill(path.join(root, '.po', 'skills', 'local'), 'local');
    const { groups } = await discoverServerSkills(execution(root), localFs, signal());
    expect(groups).toEqual([{ skills: [expect.objectContaining({ name: 'local' })] }]);
  });

  it('reports a broken domain instead of losing every other domain', async () => {
    const root = await repository(
      'plugins:\n  roots: [plugins]\n\ndomains:\n  writing:\n    plugins: [writing]\n  broken:\n    plugins: [absent]\n',
    );
    await writePlugin(root, 'writing', 'outline');

    const { groups, inventory } = await discoverServerSkills(execution(root), localFs, signal());

    expect(groups.flatMap((group) => group.skills.map((skill) => skill.name))).toEqual(['outline']);
    expect(inventory.diagnostics.some((entry) => entry.startsWith("Domain 'broken':"))).toBe(true);
  });

  it('keeps repository skills ungated and in the catalog', async () => {
    const root = await repository('domains:\n  writing: {}\n');
    await writeSkill(path.join(root, '.po', 'skills', 'house-style'), 'house-style');

    const { groups, catalog } = await discoverServerSkills(execution(root), localFs, signal());

    expect(groups).toEqual([{ skills: [expect.objectContaining({ name: 'house-style' })] }]);
    expect(catalog).toContain('house-style');
  });

  it('keeps modes other than computer-use and plan, plus git and user-feedback, local only', async () => {
    const localOnlyPackages = [
      '@agimon-ai/po-author',
      '@agimon-ai/po-git',
      '@agimon-ai/po-goal',
      '@agimon-ai/po-help',
      '@agimon-ai/po-calendar',
      '@agimon-ai/po-user-feedback',
      '@agimon-ai/po-voice',
      '@agimon-ai/po-workflow',
    ];
    const remotePackages = ['@agimon-ai/po-computer-use', '@agimon-ai/po-plan', '@example/catalog-plugin'];
    const packages = [...localOnlyPackages, ...remotePackages];
    const pluginNames = packages.map((_, index) => `plugin-${index}`);
    const root = await repository(
      `plugins:\n  roots: [plugins]\n\ndomains:\n  all:\n    plugins: [${pluginNames.join(', ')}]\n`,
    );
    await Promise.all(
      packages.map((packageName, index) => writePlugin(root, pluginNames[index]!, `skill-${index}`, packageName)),
    );

    const { groups, inventory, mcpGroups } = await discoverServerSkills(execution(root), localFs, signal());
    const localSkills = groups.flatMap((group) => group.skills.map((skill) => skill.name));
    const remoteSkills = mcpGroups.flatMap((group) => group.skills.map((skill) => skill.name));

    expect(localSkills).toEqual(packages.map((_, index) => `skill-${index}`));
    expect(inventory.skills.map((skill) => skill.name)).toEqual(localSkills);
    expect(remoteSkills).toEqual(remotePackages.map((_, index) => `skill-${index + localOnlyPackages.length}`));
  });

  it('fails closed for a malformed package identity without removing its local skill', async () => {
    const root = await repository('plugins:\n  roots: [plugins]\n\ndomains:\n  local:\n    plugins: [broken]\n');
    await writePlugin(root, 'broken', 'broken-skill');
    await writeFile(path.join(root, 'plugins', 'broken', 'package.json'), '{"name":');

    const { groups, mcpGroups } = await discoverServerSkills(execution(root), localFs, signal());

    expect(groups.flatMap((group) => group.skills.map((skill) => skill.name))).toEqual(['broken-skill']);
    expect(mcpGroups.flatMap((group) => group.skills)).toEqual([]);
  });

  it('retains each domain skill subset when another domain loads the whole plugin', async () => {
    const root = await repository(
      [
        'plugins:',
        '  roots: [plugins]',
        'domains:',
        '  narrow:',
        '    plugins:',
        '      - name: toolkit',
        '        skills: [selected]',
        '  broad:',
        '    plugins: [toolkit]',
        '',
      ].join('\n'),
    );
    await writePlugin(root, 'toolkit', 'selected', '@example/toolkit');
    await writeSkill(path.join(root, 'plugins', 'toolkit', 'skills', 'other'), 'other');

    const { groups, inventory, mcpGroups } = await discoverServerSkills(execution(root), localFs, signal());

    expect(groups).toEqual([
      { domains: ['broad'], plugins: ['toolkit'], skills: [expect.objectContaining({ name: 'other' })] },
      {
        domains: ['broad', 'narrow'],
        plugins: ['toolkit'],
        skills: [expect.objectContaining({ name: 'selected' })],
      },
    ]);
    expect(mcpGroups).toEqual(groups.map(({ plugins: _plugins, ...group }) => group));
    expect(inventory.skills.map((skill) => skill.name).sort()).toEqual(['other', 'selected']);
  });
});
