import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { WorkerThreads } from '@agimon-ai/po-contract';
import type { PoHeadlessExecutionContext } from '@agimon-ai/po-core/headless';
import type { PoMcpPluginContext, PoMcpServiceScope } from '@agimon-ai/po-core/mcpFacet';
import { createNodePlatform, createNodePlatformLayer } from '@agimon-ai/po-host-node';
import { Effect, Path } from 'effect';
import { afterEach, expect, it } from 'vitest';

import discovered from '../../src/extensions/workspaces/sessions/(backend)/skill/discovered.mcp';
import {
  bindMcpSkills,
  createMcpSkillProvider,
  MCP_SKILLS_SERVICE,
  type McpSkillProvider,
} from '../../src/services/mcpSkills';
import { discoverServerSkills as discover } from '../../src/services/serverInventory';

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

const localFs = createNodePlatform().env(tmpdir());
const cleanups: (() => Promise<unknown>)[] = [];
afterEach(async () => {
  await Promise.all(cleanups.splice(0).map((cleanup) => cleanup()));
});

/** The session services the MCP facet reads by name. */
function servicesWith(provider?: McpSkillProvider): PoMcpServiceScope {
  return { get: <T>(name: string) => (name === MCP_SKILLS_SERVICE ? (provider as T | undefined) : undefined) };
}

function remote(services: PoMcpServiceScope, domains: readonly string[], signal = new AbortController().signal) {
  return {
    services,
    signal,
    execution: {} as unknown as PoHeadlessExecutionContext,
    selection: { read: () => ({ preset: 'default', activeLayers: [], domains }), change: async () => {} },
    refresh: () => {},
    loadContext: () => {
      throw new Error('Not used by this test.');
    },
  } satisfies PoMcpPluginContext;
}

it('requires an explicit provider rather than falling back to local resources', () => {
  expect(() => bindMcpSkills(remote(servicesWith(), []))).toThrow('Discovered MCP skills are unavailable');
});

it('exposes repository and selected domain skills, deduplicates shared skills, and reads lazily', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'po-mcp-skills-'));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await mkdir(path.join(root, '.po'), { recursive: true });
  await writeFile(
    path.join(root, '.po/domains.yaml'),
    'domains:\n  writing: {}\n  code: {}\n  lean:\n    sharedSkills: false\n',
  );
  for (const [directory, name] of [
    ['.po/skills/repo', 'repo'],
    ['.claude/skills/shared', 'shared'],
  ]) {
    await mkdir(path.join(root, directory!), { recursive: true });
    await writeFile(
      path.join(root, directory!, 'SKILL.md'),
      `---\nname: ${name}\ndescription: ${name}\n---\n# ${name}\n`,
    );
  }
  const lifetime = new AbortController();
  const { mcpGroups } = await discoverServerSkills(
    { cwd: root, repoRoot: root, environment: { HOME: root } } as unknown as PoHeadlessExecutionContext,
    localFs,
    lifetime.signal,
  );
  const services = servicesWith(createMcpSkillProvider(mcpGroups, localFs, lifetime.signal));
  const selected = new AbortController();
  const context = remote(services, ['writing', 'code'], selected.signal);
  const skills = discovered(context);
  expect(skills.map((skill) => skill.name)).toEqual(['shared', 'repo']);
  expect(bindMcpSkills(remote(services, ['lean'])).map((skill) => skill.name)).toEqual(['repo']);
  expect(bindMcpSkills(remote(services, [])).map((skill) => skill.name)).toEqual(['repo']);

  const file = path.join(root, '.po/skills/repo/SKILL.md');
  await writeFile(file, '# Updated content');
  expect(await skills[1]!.read(context.execution)).toBe('# Updated content');
  await rm(file);
  await expect(skills[1]!.read(context.execution)).rejects.toThrow();
  selected.abort();
  await expect(skills[0]!.read(context.execution)).rejects.toThrow();
  expect(() => bindMcpSkills(context)).toThrow();

  const fresh = bindMcpSkills(remote(services, ['writing']));
  lifetime.abort();
  await expect(fresh[0]!.read(context.execution)).rejects.toThrow();
  expect(() => bindMcpSkills(remote(services, ['writing']))).toThrow();
});
