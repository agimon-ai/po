import { domainNamesOf, sharedSkillsFor } from '@agimon-ai/po-config/domains';
import { readHarnessState } from '@agimon-ai/po-config/harnessState';
import { BACKGROUND_CONTEXT, withAbortSignal, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoWorkerThreadsService } from '@agimon-ai/po-core/serverPlugin';
import type { DomainDiscovery } from '@agimon-ai/po-domain/plugins';
import { collectResources, discoverSkillsAsync, type NamedResource } from '@agimon-ai/po-domain/resources';
import { formatSkillsForPrompt } from '@earendil-works/pi-coding-agent';
import { Effect, Path, Result } from 'effect';

import type { ServerSkillInventory } from '../../types/skills';
import { DeferredSkillLoader } from '../deferredSkills';
import { failure, io, skillDomains } from './domains';
import { groupSkills, isMcpSkillPlugin, type SkillSource, within } from './grouping';
import type { DiscoveryInput } from './type';

export type { ServerSkillGroup, ServerSkillInventory } from '../../types/skills';

/**
 * Every skill the session could reach, grouped by what activates it.
 *
 * A cockpit `/domains` switch reconciles contributions rather than rebuilding
 * the server plugin: the session declaration is mounted once. So enumerating only the
 * launch selection would freeze the command list at whatever was selected when
 * the session host was built. Enumerating every domain up front and tagging
 * each group with its `when` lets the existing kernel refresh do the work, the
 * same way other host contributions follow selection changes.
 */
export const discoverServerSkills = Effect.fnUntraced(function* (
  execution: DiscoveryInput,
  fs: FileSystem,
  signal: AbortSignal,
  discovery?: DomainDiscovery,
  readOrigin?: () => Promise<string | null>,
  workerThreads?: PoWorkerThreadsService,
  hostHomeDirectory?: string,
) {
  if (signal.aborted) return yield* failure(signal.reason);
  const path = yield* Path.Path;
  const context = withAbortSignal(signal, BACKGROUND_CONTEXT);
  const state = readHarnessState(execution.environment, undefined, path);
  const home = execution.configHomeDirectory ?? execution.environment.HOME ?? hostHomeDirectory;
  if (!home) return yield* failure(new Error('Home directory is required to discover server skills.'));
  const repoSkills = path.join(execution.repoRoot, '.po', 'skills');
  const sources: SkillSource[] = [];
  const diagnostics: string[] = [];
  const descriptors = new Map<string, NamedResource>();
  // A malformed domain is a configuration error in one domain, so it must not
  // remove every other domain's skills. Enumerating the whole manifest is new
  // exposure here: reading the launch selection could not fail this way.
  const { manifest, pluginsFor } = yield* skillDomains(execution, fs, home, signal, diagnostics, discovery, readOrigin);
  const domains = manifest ? domainNamesOf(manifest) : [];

  // Plugin sources precede shared sources, then repository sources.
  // ponytail: Pi globally name-dedupes before domain gating. A loaded plugin
  // shadows a same-name shared fallback even when its domain is off. This is
  // the current ceiling; upgrade to selection-aware loading if collisions arise.
  // Reuse only immutable discovery paths within this invocation. The key keeps
  // plugin ordering and subsets; fs, repo, home and admitted environment are
  // fixed here. No inventory, cleanup handle or session state survives a call.
  const discovered = new Map<
    string,
    Readonly<{ paths: readonly string[]; mcpPaths: readonly string[]; plugins: readonly SkillSource[] }>
  >();
  if (manifest) {
    for (const domain of domains) {
      if (signal.aborted) return yield* failure(signal.reason);
      const result = yield* Effect.result(
        Effect.gen(function* () {
          const plugins = yield* pluginsFor(domain);
          const key = JSON.stringify(
            plugins.map(({ directory, skillDiscovery, skills, source }) => ({
              directory,
              skillDiscovery,
              skills,
              source,
            })),
          );
          const previous = discovered.get(key);
          if (previous) {
            sources.push({ domain, paths: [...previous.paths], mcpPaths: [...previous.mcpPaths] }, ...previous.plugins);
            return;
          }
          const mcpPluginRoots = (yield* Effect.forEach(
            plugins,
            (plugin) =>
              io(() => isMcpSkillPlugin(path, fs, plugin, context)).pipe(
                Effect.map((enabled) => (enabled ? path.join(plugin.directory, 'skills') : undefined)),
              ),
            { concurrency: 4 },
          )).filter((root): root is string => root !== undefined);
          yield* Effect.acquireUseRelease(
            io(() =>
              collectResources(execution.repoRoot, plugins, {
                fs,
                path,
                agents: false,
                discoverAgents: false,
                mcp: false,
                sharedSkills: false,
                environment: execution.environment,
              }),
            ),
            (collected) =>
              Effect.sync(() => {
                for (const descriptor of collected.skillSources) descriptors.set(descriptor.path, descriptor);
                const paths = Object.freeze([...collected.skillDirectories]);
                // Exact collected paths retain this domain's per-plugin skill subset.
                // A plugin root would also admit skills loaded for another domain.
                const mcpPaths = Object.freeze(paths.filter((skillPath) => within(path, skillPath, mcpPluginRoots)));
                // The same skills, admitted one plugin at a time for session-only activation. Never remote: no mcpPaths.
                const pluginSources = plugins.flatMap(({ name, directory }) => {
                  const own = paths.filter((skillPath) => within(path, skillPath, [directory]));
                  return name === undefined || own.length === 0 ? [] : [{ plugin: name, paths: own, mcpPaths: [] }];
                });
                discovered.set(key, Object.freeze({ paths, mcpPaths, plugins: pluginSources }));
                if (paths.length > 0)
                  sources.push({ domain, paths: [...paths], mcpPaths: [...mcpPaths] }, ...pluginSources);
              }),
            (collected) =>
              io(() => collected.cleanup()).pipe(
                Effect.catch((error) =>
                  Effect.sync(() => {
                    diagnostics.push(`Domain '${domain}': ${error.message}`);
                  }),
                ),
              ),
          );
        }),
      );
      if (Result.isFailure(result)) {
        const error = result.failure;
        diagnostics.push(`Domain '${domain}': ${error.message}`);
      }
    }
  }

  // Shared skills are admitted by any domain that keeps them.
  if (signal.aborted) return yield* failure(signal.reason);
  const scan = (root: string) =>
    io(() => discoverSkillsAsync(execution.repoRoot, root, 'recursive', undefined, execution.environment, path, fs));
  const [shared, repository] = yield* Effect.all(
    [scan(path.join(execution.repoRoot, '.claude', 'skills')), scan(repoSkills)],
    { concurrency: 2 },
  );
  for (const descriptor of [...shared, ...repository]) descriptors.set(descriptor.path, descriptor);
  if (shared.length > 0 && manifest) {
    const sharedPaths = shared.map((skill) => skill.path);
    for (const domain of domains) {
      if (sharedSkillsFor(manifest, [domain])) {
        sources.push({ domain, paths: sharedPaths, mcpPaths: sharedPaths });
      }
    }
  }

  // Repository-local skills belong to the repository, not to a selection.
  sources.push({ paths: [repoSkills], mcpPaths: [repoSkills] });

  if (signal.aborted) return yield* failure(signal.reason);
  // One walk for every group. Pi drops a path it has already loaded, so the
  // loader gets the unique set and each group selects its own skills back out.
  const unique = [...new Set([...sources.flatMap((source) => source.paths), ...(state.skillDirectories ?? [])])];
  const inventory = yield* DeferredSkillLoader.discover(path, execution.cwd, unique, fs, workerThreads);
  if (signal.aborted) return yield* failure(signal.reason);

  for (const descriptor of descriptors.values()) {
    for (const diagnostic of descriptor.diagnostics ?? []) diagnostics.push(`${descriptor.path}: ${diagnostic}`);
  }
  const groups = groupSkills(path, inventory.skills, sources, 'paths');
  const mcpGroups = groupSkills(path, inventory.skills, sources, 'mcpPaths');

  // The catalog still describes the active selection rather than everything on
  // disk, because it is prompt text rather than a menu.
  const activeSkills = inventory.skills.filter((skill) =>
    within(path, skill.filePath, [...(state.skillDirectories ?? []), repoSkills]),
  );
  return {
    inventory: { skills: inventory.skills, diagnostics: [...inventory.diagnostics, ...diagnostics] },
    groups,
    mcpGroups,
    relations: Object.fromEntries(
      [...descriptors].map(([filePath, descriptor]) => [filePath, descriptor.relations ?? []]),
    ),
    catalog: formatSkillsForPrompt(activeSkills) || '(no discovered skills)',
  } satisfies ServerSkillInventory;
});
