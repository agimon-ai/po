/**
 * Cached discovery of the agents visible from a working directory.
 *
 * WHY THIS IS A SERVICE AND NOT A FUNCTION:
 * Discovery reads two settings files and walks every agent directory in scope,
 * parsing the frontmatter of every file it finds. The slash-command completion
 * path asks for the agent list on each keystroke, and preflight asks again for
 * each launch, so the predecessor's plain function re-walked the tree many times
 * per second. Caching needs somewhere to live, and invalidation needs an owner.
 *
 * DESIGN PATTERNS:
 * - Two-layer validity. A short TTL bounds how stale an answer can be, and a
 *   cheap source fingerprint catches the common edits sooner than the TTL would
 * - Bounded by an LRU keyed on cwd and scope, so a long session that visits many
 *   directories cannot grow the cache without limit
 * - Mutations invalidate explicitly rather than relying on the TTL, so an agent
 *   the user just created is visible immediately
 *
 * WHY THE FINGERPRINT IS NOT ENOUGH ON ITS OWN:
 * It stats the settings files and the agent directories, not every agent file.
 * A directory's mtime moves when a file is added or removed but not when an
 * existing file's contents change, so an in-place edit is caught by the TTL
 * rather than by the fingerprint. Stat'ing every agent file on every keystroke
 * would reintroduce the cost this cache exists to remove.
 *
 * AVOID:
 * - Handing out the cached array without copying it; a caller that sorts or
 *   splices in place would corrupt every later reader
 * - Raising the TTL to hide a missing invalidate call
 */

import { getOrThrow } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';

import { PoTeamOperationError } from '../../dataTypes/teamErrors';
import type {
  AgentConfig,
  AgentDiscoveryResult,
  AgentScope,
  AgentDiscoveryContract,
  SubagentSettings,
} from '../../types/agent';
import { loadAgentsFromDir, pluginAgentDirs } from '../agentLoader';
import {
  canonicalizeDiscoveryCwd,
  type DiscoveryIo,
  getProjectAgentSettingsPath,
  getUserAgentSettingsPath,
  resolveNearestProjectAgentDirs,
  userAgentDirs,
} from '../agentProjectRoot';
import {
  applyConfiguredAgents,
  applyCustomAgentOverrides,
  applySubagentDefaults,
  EMPTY_SUBAGENT_SETTINGS,
  readSubagentSettings,
  resolveSubagentDefaultExtensions,
  resolveSubagentDefaultModel,
  resolveSubagentDefaultThinking,
} from '../agentSettings';
import { LruCache } from '../lruCache';
import { parseModelTierLabel } from '../modelInfo';
import { runTeamEffect, type TeamInvocation } from '../runWithConcurrency';
import type { TeamAgentConfig, TeamAgentConfigService } from '../teamAgentConfig';
import { mergeAgentsForScope } from '../workspaceEngine';

/** How long a discovery result may be reused without revalidation. */
const DISCOVERY_TTL_MS = 5_000;

/**
 * How many (cwd, scope) combinations stay cached.
 *
 * A session works in a handful of directories and there are three scopes, so
 * this is far above real usage; it exists to bound a pathological case.
 */
const MAX_CACHED_DISCOVERIES = 64;

const FINGERPRINT_FIELD_SEPARATOR = ':';
const FINGERPRINT_ENTRY_SEPARATOR = '|';
const MISSING_SOURCE_MARKER = '-';

interface CacheEntry {
  result: AgentDiscoveryResult;
  expiresAt: number;
  fingerprint: string;
  team: TeamAgentConfig | undefined;
}

export { mergeAgentsForScope };
/** Size and mtime of one path, or a marker when it does not exist. */
async function stampOf(io: DiscoveryIo, target: string): Promise<string> {
  try {
    const canonical = getOrThrow(await io.fs.canonicalPath(target, io.context));
    const stat = getOrThrow(await io.fs.fileInfo(canonical, io.context));
    return `${target}${FINGERPRINT_FIELD_SEPARATOR}${stat.mtimeMs}${FINGERPRINT_FIELD_SEPARATOR}${stat.size}`;
  } catch {
    // A missing settings file or agent directory is a normal state, and it has
    // to be distinguishable from a present one so that creating it invalidates.
    return `${target}${FINGERPRINT_FIELD_SEPARATOR}${MISSING_SOURCE_MARKER}`;
  }
}

export class AgentDiscoveryService implements AgentDiscoveryContract {
  readonly #agentConfig?: Pick<TeamAgentConfigService, 'currentOrUndefined'>;
  constructor(
    private readonly io: DiscoveryIo,
    agentConfig?: Pick<TeamAgentConfigService, 'currentOrUndefined'>,
    private readonly invocation?: TeamInvocation,
    private readonly mergeCatalog = mergeAgentsForScope,
  ) {
    this.#agentConfig = agentConfig;
  }

  private readonly pending = new Map<
    string,
    {
      team: TeamAgentConfig | undefined;
      fingerprint: string;
      read: Effect.Effect<AgentDiscoveryResult, PoTeamOperationError>;
    }
  >();
  private generation = 0;
  private readonly cache = new LruCache<string, CacheEntry>(MAX_CACHED_DISCOVERIES);

  /**
   * Seams for tests, as protected members rather than constructor arguments.
   *
   * Runtime tuning is not part of this service's dependency contract. A test
   * subclass overrides these values without abstracting the clock.
   */
  protected readonly ttlMs: number = DISCOVERY_TTL_MS;

  protected now(): number {
    return Date.now();
  }

  async discover(cwd: string, scope: AgentScope): Promise<AgentDiscoveryResult> {
    const generation = this.generation;
    const resolvedCwd = getOrThrow(await this.io.fs.absolutePath(cwd, this.io.context));
    const canonicalCwd = await canonicalizeDiscoveryCwd(this.io, resolvedCwd);
    const key = `${scope}${FINGERPRINT_ENTRY_SEPARATOR}${canonicalCwd}`;

    return runTeamEffect(
      Effect.gen({ self: this }, function* () {
        const team = yield* Effect.tryPromise({
          try: async () => this.#agentConfig?.currentOrUndefined(),
          catch: (cause) => new PoTeamOperationError({ cause }),
        });
        const fingerprint = yield* Effect.tryPromise({
          try: () => this.#fingerprint(canonicalCwd),
          catch: (cause) => new PoTeamOperationError({ cause }),
        });
        const cached = this.cache.get(key);
        const timestamp = this.now();
        if (cached && cached.team === team && cached.expiresAt > timestamp && cached.fingerprint === fingerprint)
          return cloneResult(cached.result);
        const pending = this.pending.get(key);
        if (pending && pending.team === team && pending.fingerprint === fingerprint)
          return cloneResult(yield* pending.read);
        const read = yield* Effect.cached(
          Effect.tryPromise({
            try: () => this.load(resolvedCwd, scope, team),
            catch: (cause) => new PoTeamOperationError({ cause }),
          }),
        );
        const entry = { team, fingerprint, read };
        if (generation === this.generation) this.pending.set(key, entry);
        try {
          const result = yield* read;
          if (this.pending.get(key) === entry)
            this.cache.set(key, { result, team, fingerprint, expiresAt: timestamp + this.ttlMs });
          return cloneResult(result);
        } finally {
          if (this.pending.get(key) === entry) this.pending.delete(key);
        }
      }),
      this.invocation,
    );
  }

  async find(cwd: string, scope: AgentScope, name: string): Promise<AgentConfig | undefined> {
    return (await this.discover(cwd, scope)).agents.find((agent) => agent.name === name);
  }

  invalidate(): void {
    this.generation++;
    this.pending.clear();
    this.cache.clear();
  }

  /**
   * A cheap stamp of everything discovery reads at the directory level.
   *
   * Deliberately independent of scope: a user-scoped and a project-scoped lookup
   * from the same directory read overlapping sources, and computing one stamp
   * keeps the stat count fixed regardless of how many scopes are queried.
   */
  async #fingerprint(cwd: string): Promise<string> {
    const sources = [
      getUserAgentSettingsPath(this.io),
      (await getProjectAgentSettingsPath(this.io, cwd)) ?? MISSING_SOURCE_MARKER,
      ...userAgentDirs(this.io),
      ...(await resolveNearestProjectAgentDirs(this.io, cwd)).readDirs,
      ...pluginAgentDirs(this.io),
    ];
    return (await Promise.all(sources.map((target) => stampOf(this.io, target)))).join(FINGERPRINT_ENTRY_SEPARATOR);
  }

  /**
   * The uncached read. Protected so a test can count how often it actually runs,
   * which is the only direct way to assert that the cache is doing its job.
   */
  protected async load(cwd: string, scope: AgentScope, team?: TeamAgentConfig): Promise<AgentDiscoveryResult> {
    const userSettingsPath = getUserAgentSettingsPath(this.io);
    const projectSettingsPath = await getProjectAgentSettingsPath(this.io, cwd);
    const userSettings: SubagentSettings =
      scope === 'project' ? EMPTY_SUBAGENT_SETTINGS : await readSubagentSettings(this.io, userSettingsPath);
    const projectSettings: SubagentSettings =
      scope === 'user' ? EMPTY_SUBAGENT_SETTINGS : await readSubagentSettings(this.io, projectSettingsPath);

    const legacyDefaultModel = resolveSubagentDefaultModel(
      userSettings,
      projectSettings,
      userSettingsPath,
      projectSettingsPath,
    );
    const configModels = team?.defaults?.model !== undefined || team?.defaults?.fallbackModels !== undefined;
    const packagePrimaryModel = team?.models?.[0];
    const packageTierLabel = parseModelTierLabel(packagePrimaryModel);
    const defaultModel =
      packagePrimaryModel && team
        ? {
            type: configModels ? ('config.subagents.model' as const) : ('packages.team.defaultModel' as const),
            scope: configModels ? ('config' as const) : ('package' as const),
            path: team.path ?? '',
            model: packagePrimaryModel,
            ...(packageTierLabel ? { tierLabel: packageTierLabel } : {}),
          }
        : legacyDefaultModel;
    const defaultThinking =
      team?.defaults?.thinking ?? resolveSubagentDefaultThinking(userSettings, projectSettings, projectSettingsPath);
    const defaultExtensions = resolveSubagentDefaultExtensions(userSettings, projectSettings, projectSettingsPath);

    const resolve = (agents: AgentConfig[]): AgentConfig[] =>
      applyCustomAgentOverrides(
        applySubagentDefaults(agents, defaultModel, defaultThinking, defaultExtensions),
        userSettings,
        projectSettings,
        userSettingsPath,
        projectSettingsPath,
      );

    const projectDirs = await resolveNearestProjectAgentDirs(this.io, cwd);
    const loadDirs = async (dirs: string[], source: AgentConfig['source']): Promise<AgentConfig[]> =>
      resolve((await Promise.all(dirs.map((dir) => loadAgentsFromDir(this.io, dir, source)))).flat());
    const plugin = await loadDirs(pluginAgentDirs(this.io), 'plugin');
    const user = scope === 'project' ? [] : await loadDirs(userAgentDirs(this.io), 'user');
    const project = scope === 'user' ? [] : await loadDirs(projectDirs.readDirs, 'project');

    return {
      // A disabled agent is dropped last, so that an override which re-enables
      // one has already been applied by the time this runs.
      agents: applyConfiguredAgents(
        this.mergeCatalog(scope, user, project, plugin),
        team?.defaults?.agents,
        'config.yaml',
      ).filter((agent) => agent.disabled !== true),
      projectAgentsDir: projectDirs.preferredDir,
      modelScope: projectSettings.modelScope ?? userSettings.modelScope,
    };
  }
}

/**
 * Copy the parts a caller could mutate in place.
 *
 * The agent objects themselves are treated as immutable by every consumer, so
 * only the array is copied; deep-cloning every config on each keystroke would
 * cost more than the walk this cache replaced.
 */
function cloneResult(result: AgentDiscoveryResult): AgentDiscoveryResult {
  return { ...result, agents: [...result.agents] };
}
