/**
 * `subagent` tool config file: read/write, and the scoped `ExtensionConfig`
 * shape this v1 tool surface actually consumes.
 *
 * PORTED FROM `po-subagents/src/extension/config.ts`, WITH THE CONFIG
 * SHAPE DELIBERATELY NARROWED, NOT COPIED WHOLESALE:
 * The predecessor's `ExtensionConfig` also carries TUI-rendering fields
 * (`fleetView`, `fleetViewPlacement`, `asyncWidget`) and fields owned by
 * ports still in progress elsewhere (`intercomBridge` is G5's,
 * `proactiveSkillSubagents` has no owner in this package yet). Modeling
 * those here would mean guessing a shape for something this task does not
 * read and cannot verify, rather than the domain that actually owns each
 * field defining it when it lands. `asyncByDefault`/`forceTopLevelAsync`
 * are dropped outright, the config-level twin of `schemas.ts` dropping the
 * `async` parameter - there is no other mode to default toward or force
 * away from.
 *
 * `toolDescriptionMode` IS kept, unlike the TUI fields above: it selects
 * which markdown text becomes the `ToolDefinition.description` this tool
 * registers - what the MODEL reads to decide how to call the tool, not
 * anything rendered for a human. That is this tool's own concern, not G8's.
 *
 * A config file written by the predecessor may still contain any of those
 * fields; `readConfigForUpdate`/`saveConfig` round-trip through
 * `JSON.parse`/`JSON.stringify` on the whole object, so fields this type
 * does not declare survive a read-modify-write cycle untouched rather than
 * being silently dropped - they are simply invisible to this tool's own
 * logic until whoever owns them ports the corresponding reader.
 *
 * `loadConfig`'s failure path reports through a plain return value, not
 * `console.*` - the child's stdout is the captured transcript (a standing
 * rule across this package), and this reader also runs in-process for the
 * parent/main session, where `console.error` would still be an ad hoc,
 * unstructured side channel outside whatever this package's own log sink is.
 */

import { readTextIfExists, writeFileAtomic } from '@agimon-ai/po-core/platform';

import type { ArtifactDirPreference, ToolBudgetConfig } from '../../types';
import type { DiscoveryIo } from '../agentProjectRoot';
import type { CompletionBatchConfig } from '../completionBatcher';
import { getAgentDir } from '../configDir';

/** The session files and home the config is read from. Never the host's own. */
export type ConfigIo = Pick<DiscoveryIo, 'fs' | 'context' | 'environment' | 'homeDirectory' | 'path'>;

const ARTIFACT_DIR_PREFERENCES = new Set<ArtifactDirPreference>(['project', 'session', 'temp']);

export interface TopLevelParallelConfig {
  /**
   * Hard cap on how many children one top-level PARALLEL call may DECLARE.
   * Defaults to 30. This bounds one call's width only - see
   * `DEFAULT_PARALLEL_MAX_TASKS` in `spawnPlan.ts` for why `concurrency`
   * cannot serve that purpose, and `maxLiveRuns` for the bound that survives
   * concurrent calls.
   */
  maxTasks?: number;
  /** How many children may be started at once. Throttles launch rate, not the number running. Defaults to 4. */
  concurrency?: number;
  /**
   * Process-wide ceiling on children ALIVE at once, across every concurrent
   * call. Defaults to 30, the same as `maxTasks`, so a single call behaves
   * exactly as it did before admission control existed. Lower it on a small
   * machine (each Pi child was measured at 82-218 MB RSS); raise it when the
   * host can carry more.
   */
  maxLiveRuns?: number;
  /**
   * How long a queued child waits for a free slot before it is refused as a
   * per-child error. Defaults to 300000 (5 minutes).
   */
  admissionTimeoutMs?: number;
}

export type ToolDescriptionMode = 'full' | 'compact' | 'custom';

/**
 * The `subagent` config surface this tool's dispatch (`spawnPlan.ts`,
 * `managementActions.ts`) actually reads. See the module header for what
 * is deliberately not modeled yet and why.
 */
export interface ExtensionConfig {
  defaultSessionDir?: string;
  maxSubagentDepth?: number;
  completionBatch?: CompletionBatchConfig;
  toolBudget?: ToolBudgetConfig;
  parallel?: TopLevelParallelConfig;
  /** Where to store subagent artifact files. Defaults to "session" beside the Pi transcript. Set to "project" for cwd/.po-team, or "temp" for OS temp. */
  artifactDir?: ArtifactDirPreference;
  /**
   * How long a spawn waits for a child to signal it started before giving up.
   * Defaults to 10s. Deliberately NOT derived from the caller's `timeoutMs`:
   * that conflates "the child failed to boot" with "the work takes a while",
   * so a generous run timeout used to turn a dead child into a multi-minute
   * hang. Internal-only - a model has no useful basis for setting it.
   */
  handshakeTimeoutMs?: number;
  /**
   * Whether to append the orchestration addendum to the parent session's
   * system prompt. Defaults to enabled; set `false` to get the tools without
   * the guidance. See `orchestratorPrompt.ts` for why this is default-on.
   */
  orchestratorPrompt?: boolean;
  /** Tool description variant registered for the parent-facing subagent tool. Defaults to full. */
  toolDescriptionMode?: ToolDescriptionMode;
}

export function getConfigPath(io: Pick<ConfigIo, 'environment' | 'homeDirectory' | 'path'>): string {
  return io.path.join(getAgentDir(io.path, io.environment, io.homeDirectory), 'extensions', 'subagent', 'config.json');
}

async function readConfigForUpdate(io: ConfigIo, configPath: string): Promise<ExtensionConfig> {
  const raw = await readTextIfExists(io.fs, configPath, io.context);
  if (raw === undefined) return {};
  const parsed = JSON.parse(raw) as unknown;
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Subagent config at '${configPath}' must be a JSON object`);
  }
  const config = parsed as Record<string, unknown>;
  if (config.artifactDir !== undefined && !ARTIFACT_DIR_PREFERENCES.has(config.artifactDir as ArtifactDirPreference)) {
    throw new Error(`config.artifactDir must be "project", "session", or "temp"`);
  }
  return parsed as ExtensionConfig;
}

export async function saveConfig(io: ConfigIo, config: ExtensionConfig): Promise<void> {
  await writeFileAtomic(io.fs, getConfigPath(io), `${JSON.stringify(config, null, '\t')}\n`, io.context, io.path);
}

export async function updateConfig(
  io: ConfigIo,
  updater: (config: ExtensionConfig) => ExtensionConfig,
): Promise<ExtensionConfig> {
  const next = updater(await readConfigForUpdate(io, getConfigPath(io)));
  await saveConfig(io, next);
  return next;
}

export interface LoadedConfig {
  config: ExtensionConfig;
  /** Present only when the file existed but could not be parsed/validated; `config` is `{}` in that case. */
  loadError?: string;
}

/**
 * Never throws. A malformed config degrades to defaults, reported via `loadError` rather than `console.*`.
 * The session composition root loads this once; callers take that result rather than reading again.
 */
export async function loadConfig(io: ConfigIo): Promise<LoadedConfig> {
  const configPath = getConfigPath(io);
  try {
    return { config: await readConfigForUpdate(io, configPath) };
  } catch (error) {
    return {
      config: {},
      loadError: `Failed to load subagent config from '${configPath}': ${(error as Error).message}`,
    };
  }
}
