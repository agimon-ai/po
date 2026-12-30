import { domainNamesOf, sharedSkillsFor } from '@agimon-ai/po-config/domains';
import { readHarnessState } from '@agimon-ai/po-config/harnessState';
import { BACKGROUND_CONTEXT, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import type { DomainDiscovery } from '@agimon-ai/po-domain/plugins';
import { Effect, Path, Result } from 'effect';

import type { ServerSkillInventory } from '../../types/skills';
import { formatSkillsForPrompt } from './catalog';
import { failure, io, skillDomains } from './domains';
import { groupSkills, isMcpSkillPlugin, type SkillSource, within } from './grouping';
import { loadSkills, walkSkills, walkDeferredPaths, type FoundSkill } from './portable';
import type { DiscoveryInput } from './type';

export type { ServerSkillGroup, ServerSkillInventory } from '../../types/skills';

function message(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/** A plugin's skill subset filter, as po-domain's collectResources applies it. Undefined keeps everything. */
function keepsName(allowed: readonly string[] | undefined, name: string): boolean {
  if (!allowed) return true;
  return allowed.some((pattern) =>
    pattern.includes('*')
      ? new RegExp(`^${pattern.split('*').map(escapeRegExp).join('.*')}$`).test(name)
      : pattern === name,
  );
}

/**
 * The edge build of skill discovery, mirroring the Node build over the session file system.
 *
 * Every domain's local plugin skills, the shared `.claude/skills` for domains that keep them, then
 * the repository's `.po/skills`. The edge materializer checks pinned npm sources against the host marketplace.
 * A rejected source leaves every other domain's skills in place. The home directory is
 * the platform's, never the session environment's HOME.
 */
export const discoverServerSkills = Effect.fnUntraced(function* (
  execution: DiscoveryInput,
  fs: FileSystem,
  signal: AbortSignal,
  discovery?: DomainDiscovery,
  readOrigin?: () => Promise<string | null>,
  _workerThreads?: unknown,
  hostHomeDirectory?: string,
) {
  if (signal.aborted) return yield* failure(signal.reason);
  const path = yield* Path.Path;
  const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
  const home = execution.configHomeDirectory ?? hostHomeDirectory;
  if (!home) return yield* failure(new Error('Home directory is required to discover server skills.'));
  const repoSkills = path.join(execution.repoRoot, '.po', 'skills');
  const sources: SkillSource[] = [];
  const diagnostics: string[] = [];
  const found: FoundSkill[] = [];

  const { manifest, pluginsFor } = yield* skillDomains(execution, fs, home, signal, diagnostics, discovery, readOrigin);
  const domains = manifest ? domainNamesOf(manifest) : [];

  // Standalone plugins have no domain gate, even when the owner has no named domains.
  const standaloneDirectories = new Set<string>();
  // Plugin sources precede shared sources, then repository sources.
  for (const domain of [undefined, ...domains]) {
    if (signal.aborted) return yield* failure(signal.reason);
    const result = yield* Effect.result(
      Effect.gen(function* () {
        const plugins = yield* pluginsFor(domain);
        const domainSkills: FoundSkill[] = [];
        const mcpPaths: string[] = [];
        for (const plugin of plugins) {
          if (domain === undefined) standaloneDirectories.add(plugin.directory);
          else if (standaloneDirectories.has(plugin.directory)) continue;
          const skills = (yield* walkSkills(
            path,
            fs,
            path.join(plugin.directory, 'skills'),
            plugin.skillDiscovery ?? 'recursive',
            context,
            signal,
            diagnostics,
          )).filter((skill) => keepsName(plugin.skills, skill.name));
          domainSkills.push(...skills);
          if (yield* io(() => isMcpSkillPlugin(path, fs, plugin, context)))
            mcpPaths.push(...skills.map((skill) => skill.path));
        }
        // A domain that fails part way contributes nothing, as on Node.
        found.push(...domainSkills);
        if (domainSkills.length > 0)
          sources.push({
            ...(domain === undefined ? {} : { domain }),
            paths: domainSkills.map((skill) => skill.path),
            mcpPaths,
          });
      }),
    );
    if (Result.isFailure(result)) {
      const error = result.failure;
      diagnostics.push(`${domain === undefined ? 'Standalone plugins' : `Domain '${domain}'`}: ${message(error)}`);
    }
  }

  // Shared skills are admitted by any domain that keeps them.
  if (signal.aborted) return yield* failure(signal.reason);
  const shared = yield* walkSkills(
    path,
    fs,
    path.join(execution.repoRoot, '.claude', 'skills'),
    'recursive',
    context,
    signal,
    diagnostics,
  );
  if (shared.length > 0) {
    found.push(...shared);
    const sharedPaths = shared.map((skill) => skill.path);
    for (const domain of domains) {
      if (manifest && sharedSkillsFor(manifest, [domain])) {
        sources.push({ domain, paths: sharedPaths, mcpPaths: sharedPaths });
      }
    }
  }

  // Repository-local skills belong to the repository, not to a selection.
  found.push(...(yield* walkSkills(path, fs, repoSkills, 'recursive', context, signal, diagnostics)));
  sources.push({ paths: [repoSkills], mcpPaths: [repoSkills] });

  const extra = readHarnessState(execution.environment, undefined, path).skillDirectories ?? [];
  const deferred = yield* walkDeferredPaths(path, fs, execution.repoRoot, extra, context, signal, diagnostics);
  found.push(...deferred);
  if (signal.aborted) return yield* failure(signal.reason);
  const inventory = loadSkills(path, found);
  const activePaths = [repoSkills, ...deferred.map((skill) => skill.path)];
  const activeSkills = inventory.skills.filter((skill) => within(path, skill.filePath, activePaths));
  return {
    inventory: { skills: inventory.skills, diagnostics: [...inventory.diagnostics, ...diagnostics] },
    groups: groupSkills(path, inventory.skills, sources, 'paths'),
    mcpGroups: groupSkills(path, inventory.skills, sources, 'mcpPaths'),
    catalog: formatSkillsForPrompt(activeSkills) || '(no discovered skills)',
  } satisfies ServerSkillInventory;
});
