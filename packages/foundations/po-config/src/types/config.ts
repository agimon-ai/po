import type { PoLogLevel } from '@agimon-ai/po-contract/observability';
import type { PoMcpProjection } from '@agimon-ai/po-core/mcpProjection';
import type { PoHostCommandCapRule } from '@agimon-ai/po-core/packageApi';
import type { Stream } from 'effect';

import type { PersonaIdentity, PersonaVoiceOverride } from './profiles';

export { PO_CONFIG_SERVICE } from '@agimon-ai/po-core/serverPlugin';

export type ProjectTrust = 'ask' | 'always' | 'never';
export type PlanningThinkingLevel = 'off' | 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max';
export type VoiceEngine = 'auto' | 'whisper-cpp' | 'openai-whisper' | 'mlx-whisper';
export type VoiceMode = 'legacy' | 'live';
export type VoiceTtsEngine = 'macos-say';

export interface PlanningAgentConfig {
  model?: string;
  thinking?: PlanningThinkingLevel;
}
/** A plan mode the person defined: its brief is added to the Plan prompt while it is selected. */
export interface PlanningModeDefinition {
  label: string;
  description?: string;
  brief: string;
}
export interface PlanningModeConfig {
  main?: PlanningAgentConfig;
  subagents?: PlanningAgentConfig;
  plansDirectory?: string;
  /** Custom plan modes by id. A workspace entry replaces the host entry with the same id. */
  modes?: Record<string, PlanningModeDefinition>;
}
/**
 * Ratios of the context window at which each autocompact pass fires.
 *
 * Held as plain numbers so a reader can see the ladder in one place. The
 * package owns the defaults and the ordering rule; this only carries what the
 * file said.
 */
export interface AutocompactThresholdConfig {
  pass1?: number;
  pass2?: number;
  pass3?: number;
}
/**
 * Absolute token checkpoints one matching model pins, replacing the ratio for
 * that pass when it would fire earlier.
 *
 * A pass left unset keeps its ratio value, so an entry may pin one rung of the
 * ladder without restating the rest.
 */
export interface AutocompactTokenConfig {
  pass1?: number;
  pass2?: number;
  pass3?: number;
}
/**
 * One per-model override rule.
 *
 * `model` is a glob. A pattern containing `/` is matched against `provider/id`,
 * anything else against the bare model id, because the wildcard does not cross
 * the separator. Entries are tried in file order and the first match wins.
 */
export interface AutocompactOverrideConfig {
  model: string;
  tokens: AutocompactTokenConfig;
}
export interface AutocompactModeConfig {
  /** Quiet minutes before a trusted assistant session may compact without a turn. */
  assistantIdleMinutes?: number;
  enabled?: boolean;
  model?: string;
  thinking?: PlanningThinkingLevel;
  thresholds?: AutocompactThresholdConfig;
  overrides?: AutocompactOverrideConfig[];
}
/** Global-only. Automatic extraction is opt-in: it sends session text to the auxiliary model. */
export interface ProfileMemoryConfig {
  automatic?: boolean;
}
/**
 * Defaults for every Team subagent. Wins over the Team package entry in
 * presets.yaml for the model list; excluded tools are added to the layers' own.
 */
export interface ArtifactsConfig {
  /** Workspace-relative parent folder for new sessions' artifact folders. Repository-only; existing sessions keep their folder. */
  parent?: string;
}
export interface CanvasConfig {
  /** Where New canvas saves boards: a workspace-relative folder or `artifact:<folder>`. Unset saves to `artifact:canvas`. */
  directory?: string;
}
export interface WorkflowsConfig {
  recovery?: {
    /**
     * True makes a recovery refuse an edited workflow that adds jobs before its restart point. Unset or false lets
     * it adopt such an edit, for workflows still being written. The restart job must still exist either way.
     */
    checkEdits?: boolean;
  };
}
export interface NotificationsAlertsConfig {
  /** Interrupt when an approval card needs a decision. Defaults to true. */
  approvals?: boolean;
  /** Interrupt when the agent needs input or asks a question. Defaults to true. */
  input?: boolean;
  /** Interrupt when a top-level run finishes without needing input. Defaults to false. */
  finished?: boolean;
}
export interface NotificationsConfig {
  /**
   * True runs one model check when a session settles with no background work, telling a finished
   * session from one waiting on a question. Unset or false keeps the plain finished notice.
   */
  idleCheck?: boolean;
  /** `provider/model-id` that runs the idle check. Unset, or unavailable, uses the session model. */
  idleCheckModel?: string;
  /** Reasoning for the idle check only. Defaults to off. */
  idleCheckThinking?: PlanningThinkingLevel;
  /** Seconds a session must stay quiet before the idle check runs. Unset waits 180. */
  idleCheckDelaySeconds?: number;
  /** True lets the idle check save the waiting questions as a feedback card. Unset or false sends the notice only. */
  idleCard?: boolean;
  /** Alert categories allowed to interrupt the person. Muting hides interruptions only, never cards or history. */
  alerts?: NotificationsAlertsConfig;
}
/** Host-only model defaults Po owns; credentials stay out of config. */
export interface ModelsConfig {
  /** `provider/model-id` new sessions start on when no `defaultTier` model is usable. */
  default?: string;
  /** The tier new sessions start on: its first usable model wins over `default`. */
  defaultTier?: 'fast' | 'standard' | 'strong';
  /** Reasoning new sessions start with. */
  thinking?: PlanningThinkingLevel;
  /** `provider/model-id` entries the pickers list first. */
  pinned?: string[];
  /** Background model tiers plugins fall back to after their own models. */
  tiers?: ModelTiersConfig;
}
/** One tier: `provider/model-id` entries (optionally `:level`) in the order to try, and the tier's effort. */
export interface ModelTierConfig {
  models: string[];
  thinking?: PlanningThinkingLevel;
}
/** Background model tiers, lowest first; a consumer escalates upward, never down. */
export interface ModelTiersConfig {
  fast?: ModelTierConfig;
  standard?: ModelTierConfig;
  strong?: ModelTierConfig;
}
/** Host-only provider setup. Package sources run code, so a repository may not declare them. */
export interface ProvidersConfig {
  /** Pi package sources (`npm:`, `git:` or an absolute path) loaded for providers and bridges. */
  packages?: string[];
}
export interface PoReviewFeatureConfig {
  fallbackModels?: readonly string[];
  trigger?: 'artifact' | 'on-demand';
  enabled?: boolean;
  models?: string[];
}
export interface PoReviewConfig {
  features?: Record<string, PoReviewFeatureConfig>;
  model?: string;
  thinking?: PlanningThinkingLevel;
  fallbackModels?: string[];
  timeoutMs?: number;
  fallback?: 'configured' | 'any';
}
export interface SubagentsConfig {
  model?: string;
  thinking?: PlanningThinkingLevel;
  fallbackModels?: string[];
  excludeTools?: string[];
  /** One named agent's model and thinking. They win over its file's frontmatter and the defaults above. */
  agents?: Record<string, PlanningAgentConfig>;
}
export interface ComputerUseConfig {
  liveDesktop?: {
    enabled?: boolean;
    vision?: boolean;
    control?: boolean;
    hybridInput?: boolean;
    defaultRetention?: 'ephemeral' | 'record';
    cursorSpeed?: 'slow' | 'normal' | 'fast' | 'instant';
  };
  enabled?: boolean;
}
/**
 * What Po Desktop hands its server and agents from your login shell. Global-only and read at
 * launch. The core variables (HOME, PATH, SHELL, USER, LOGNAME, USERNAME, TMPDIR, TEMP, TMP)
 * always pass, because Po itself cannot start without them.
 */
export interface DesktopEnvironmentConfig {
  /** Start from every login-shell variable (the default) or from the core variables only. */
  inherit?: 'all' | 'core';
  /** Name patterns, `*` matching anything and case ignored, removed after inheriting. */
  exclude?: string[];
  /** When non-empty, only names matching one of these patterns pass, besides the core variables. */
  includeOnly?: string[];
  /** Fixed values added last, so they win over anything inherited. */
  set?: Record<string, string>;
}

export interface EditorConfig {
  command?: string;
}
/** How browse-tool launches Chromium. Global-only: one daemon serves every repository. */
export interface BrowseConfig {
  /** Unset keeps browse-tool's built-in choice. */
  engine?: 'cloak' | 'chrome-for-testing';
  /** What to do when CloakBrowser cannot start. Unset means stop with the error. */
  fallback?: 'none' | 'chrome-for-testing';
}
/** iOS simulator pool settings. Global-only: one pool serves every repository. */
export interface IosPoolConfig {
  /** Simulators kept booted while idle. Unset leaves the consumer default. */
  minBooted?: number;
  /** Most simulators booted at once. */
  maxBooted?: number;
  /** Most simulators the pool creates in total. */
  maxDevices?: number;
  /** Minutes a booted simulator may sit idle before it shuts down. */
  idleShutdownMinutes?: number;
  /** Seconds a lease request waits for a free simulator. */
  waitTimeoutSeconds?: number;
  /** Simulator device type identifier for new devices. */
  deviceType?: string;
  /** Simulator runtime identifier for new devices. */
  runtime?: string;
}
/** How Po drives iOS simulators and devices. Global-only: one pool serves every repository. */
export interface IosConfig {
  pool?: IosPoolConfig;
  /** Path to the iOS helper binary. Unset keeps the bundled helper. */
  helperPath?: string;
  device?: {
    /** Apple development team used to sign builds for physical devices. */
    developmentTeam?: string;
    /** Per hardware UDID. Unlisted phones remain available; does not grant acquisition approval. */
    availability?: Record<string, 'available' | 'excluded'>;
  };
}
/** Host-only Runner admission, applied on server restart. */
export interface RunnerConfig {
  maxHeavyJobs?: number;
  commandCaps?: readonly PoHostCommandCapRule[];
}
export interface VoiceModelConfig {
  path?: string;
  id?: string;
}
export interface VoiceAdapterConfig {
  binary?: string;
  model: VoiceModelConfig;
}
export interface VoiceTtsConfig {
  engine: VoiceTtsEngine;
  voice?: string;
  rate?: number;
}
export interface VoiceAutoCaptureConfig {
  /** Tried first for correction and narration. Unset uses the host's fast model tier. */
  model?: string;
  startPhrases?: string[];
  stopPhrases?: string[];
  composeOpenPhrases?: string[];
  composeSendPhrases?: string[];
  composeCancelPhrases?: string[];
  utteranceIdleMs?: number;
  composeUtteranceIdleMs?: number;
  composeNudgeMs?: number;
  transcriptionTimeoutMs?: number;
  tts: VoiceTtsConfig;
}
export interface ResolvedVoiceAutoCaptureConfig {
  model?: string;
  startPhrases: string[];
  stopPhrases: string[];
  composeOpenPhrases: string[];
  composeSendPhrases: string[];
  composeCancelPhrases: string[];
  utteranceIdleMs: number;
  composeUtteranceIdleMs: number;
  composeNudgeMs: number;
  transcriptionTimeoutMs?: number;
  tts: VoiceTtsConfig;
}
export interface VoiceConfig {
  mode?: VoiceMode;
  engine?: VoiceEngine;
  language?: string;
  recorder?: { binary?: string; device?: string };
  adapters?: {
    'whisper-cpp'?: VoiceAdapterConfig;
    'openai-whisper'?: VoiceAdapterConfig;
    'mlx-whisper'?: VoiceAdapterConfig;
  };
  autoCapture?: VoiceAutoCaptureConfig;
  /** Live conversation settings. Global-only; unset fields use the realtime defaults. */
  live?: {
    provider?: 'auto' | 'openai-realtime' | 'codex-hybrid';
    realtimeModel?: string;
    screenPlanner?: boolean;
    visionModel?: 'gpt-6.1-terra' | 'gpt-6-luna';
    /** Fast computer use models as `provider/id` or a tier name, tried in this order and then the Fast tier. */
    fastModel?: string;
    fastModel2?: string;
    fastModel3?: string;
    voice?: string;
    model?: string;
  };
}
export interface ResolvedVoiceConfig {
  mode: VoiceMode;
  engine: VoiceEngine;
  language: string;
  recorder: { binary?: string; device: string };
  adapters: NonNullable<VoiceConfig['adapters']>;
  autoCapture?: ResolvedVoiceAutoCaptureConfig;
}
/**
 * The matrix a repository selects by default.
 *
 * Read by `po sync`, which pins it into the generated Pi config so a plain
 * `pi` session starts on the same matrix the repository declares. The launcher
 * keeps taking its selection from flags and the environment.
 */
export interface PoSelectionConfig {
  preset?: string;
  domains?: string[];
  profile?: string;
}

/** The selection persisted in a Pi session entry. */
export interface PoConfigSelection {
  readonly version: 1;
  readonly preset: string;
  readonly domains: readonly string[];
  readonly profile?: string;
  /** Canonical identity of the parent/child extension composition. */
  readonly compositionFingerprint?: string;
}

export type PoConfigTransitionStrategy = 'pi-reload' | 'process-relaunch';
export type PoConfigTransitionPhase = 'pending' | 'applied' | 'aborted' | 'superseded';

export interface PoConfigTransitionRecord {
  readonly version: 1;
  readonly operationId: string;
  readonly active: PoConfigSelection;
  readonly target: PoConfigSelection;
  readonly strategy: PoConfigTransitionStrategy;
  readonly phase: PoConfigTransitionPhase;
}

/** A transition journal target that has not yet received an explicit fresh-session acknowledgement. */
export type PoConfigPendingSelection = PoConfigTransitionRecord & { readonly phase: 'pending' };

/** A named repository workspace, declared in `.po/workspaces.yaml`. */
export interface WorkspaceDeclaration {
  name: string;
  /** Repository-root-relative workspace path, defaulting to `.`. */
  path?: string;
  alias?: string;
  instructions?: string;
  /** Free-form JSON data. Each plugin validates and interprets its own values. */
  metadata?: Record<string, unknown>;
}

/**
 * A repository's proposed reporting hierarchy, declared next to its workspaces. It grants nothing until the host
 * owner approves the exact resolved workspaces; both names are declaration keys in the same file.
 */
export interface WorkspaceCoordinationDeclaration {
  coordinator: string;
  members: string[];
}

/** One database target in config.yaml. Never a plaintext connection string: name an env var or a 0600 file. */
export interface DatabaseTargetConfig {
  readonly adapter?: 'sqlite' | 'postgres';
  readonly urlEnv?: string;
  readonly secretFile?: string;
  readonly backupOnMigrate?: boolean;
  readonly slowTxWarnMs?: number;
}
/**
 * Models the host owner supplies for a dialect a package does not ship, by package, logical name and dialect. SQLite is
 * canonical and every package ships it, so only PostgreSQL can be missing.
 */
export type DatabaseModelsConfig = Readonly<
  Record<string, Readonly<Record<string, { readonly postgres?: { readonly entry: string } }>>>
>;
/** config.yaml `database:`: shared defaults, with `host:` and `sessions:` overrides. */
export interface DatabaseConfig extends DatabaseTargetConfig {
  readonly host?: DatabaseTargetConfig;
  readonly sessions?: DatabaseTargetConfig;
  /** Used only after `po db prepare` and `po db approve`. */
  readonly models?: DatabaseModelsConfig;
}
/** One target's effective settings after overrides. */
export interface ResolvedDatabaseTarget extends DatabaseTargetConfig {
  readonly adapter: 'sqlite' | 'postgres';
}

/** Limits for the disposable workspace-scoped content-addressable cache. */
export interface WorkspaceCacheConfig {
  /** Maximum cached bytes per workspace. `0` disables persistence. */
  maxBytes?: number;
  /** Maximum bytes per cached object (at least 1024, and at most `maxBytes` when `maxBytes > 0`). */
  maxObjectBytes?: number;
  /** Days an entry may sit idle before TTL eviction (1 to 365). */
  idleTtlDays?: number;
}
/** config.yaml `cache:` limits. */
export interface CacheConfig {
  workspace?: WorkspaceCacheConfig;
}

/** One background model prompt override. See the prompt service for layering and the locked contract. */
export interface PromptOverrideConfig {
  /** `append` adds after the default editable text; `replace` swaps it. The locked contract always follows. */
  mode: 'append' | 'replace';
  /** Strict Liquid subset; a YAML list of lines is joined with newlines. */
  template: string;
  /** The default version the override was written against, so a newer default reports it as stale. */
  baseVersion?: number;
}
export interface PoConfig {
  /** Host-only marketplace authority. Repository and member settings cannot redirect package installs. */
  marketplace?: { url: string };
  /** Repository-only workspace declarations, never inherited from personal config. */
  workspaces?: WorkspaceDeclaration[];
  modes?: { planning?: PlanningModeConfig; autocompact?: AutocompactModeConfig };
  computerUse?: ComputerUseConfig;
  /** Host-only. Absent keeps the local SQLite database. */
  database?: DatabaseConfig;
  desktopEnvironment?: DesktopEnvironmentConfig;
  profileMemory?: ProfileMemoryConfig;
  /** Host-only. */
  models?: ModelsConfig;
  /** Host-only. */
  providers?: ProvidersConfig;
  review?: PoReviewConfig;
  subagents?: SubagentsConfig;
  /** Repository-only, never inherited from personal config. */
  artifacts?: ArtifactsConfig;
  /** Repository value wins over personal. */
  canvas?: CanvasConfig;
  /** Host and repository; the repository value wins. */
  workflows?: WorkflowsConfig;
  /** Host and repository; the repository value wins. */
  notifications?: NotificationsConfig;
  /** Host sets ceilings; repository may only tighten limits or disable caching (`maxBytes: 0`). */
  cache?: CacheConfig;
  projectTrust: ProjectTrust;
  editor?: EditorConfig;
  browse?: BrowseConfig;
  ios?: IosConfig;
  runner?: RunnerConfig;
  voice?: VoiceConfig;
  selection?: PoSelectionConfig;
  /**
   * Default layout identifier, resolved against the available web template packages, and the chosen
   * background: `<pluginId>/<fillId>` of an installed `backdrop` fill, or `none`. Unset shows Po's bamboo.
   */
  web?: { template?: string; backdrop?: string; port?: number; headlessPort?: number };
  /**
   * Host-only package-source watching and reload policy. `atomicReload` (default true) swaps a replaced plugin
   * two-phase so callers never see a gap; false restores stop-first replacement. `targetedReload` (default true)
   * reloads only the plugins a watched edit touched and the sessions that reach them; false restores the
   * host-wide scope check.
   */
  server?: { watchPackages?: boolean; atomicReload?: boolean; targetedReload?: boolean; logLevel?: PoLogLevel };
  /** Phone app layout identifier, resolved against the native templates the admitted packages offer. */
  native?: { template?: string };
  /**
   * Background model prompt overrides by prompt id. Host and repository both accept them, but the merged config
   * leaves them out: the prompt service reads each raw layer, host first.
   */
  prompts?: Record<string, PromptOverrideConfig>;
  /** Host-only Wake planner and evaluator model choices. Each model is a tier name or `provider/model-id[:level]`. */
  wake?: WakeConfig;
}

/** Host-wide Wake planner choice, stored under `wake.planner`. */
export interface WakePlannerConfig {
  /** A tier (`fast`, `standard`, `strong`) or `provider/model-id[:level]`. */
  model?: string;
  thinkingLevel?: PlanningThinkingLevel;
}

/** Host-wide Wake evaluator choice, stored under `wake.evaluator`. */
export interface WakeEvaluatorConfig {
  /** Ordered tier names or `provider/model-id[:level]` preferences. */
  models?: string[];
  model?: string;
  enabled?: boolean;
  steeringPacketEnabled?: boolean;
  thinkingLevel?: PlanningThinkingLevel;
  maxTurns?: number;
  timeoutMs?: number;
}

export interface WakeConfig {
  planner?: WakePlannerConfig;
  evaluator?: WakeEvaluatorConfig;
}

export type { PackageAttribution } from '@agimon-ai/po-core/contextProjection';
import type { PackageAttribution } from '@agimon-ai/po-core/contextProjection';

export interface HarnessState {
  root?: string;
  /** The one named preset this session runs under. */
  preset: string;
  temporaryDirectory?: string;
  domains: string[];
  /** The layer components the preset resolved to. */
  layers: string[];
  /**
   * Which mode, layer, or domain admitted each package, keyed by the package
   * name exactly as its manifest spells it.
   *
   * The composition resolves this on its way to a flat list of entry paths and
   * has no further use for it, so without somewhere to put it the causal link
   * between a mode and the tools it brought is lost the moment the session
   * starts. A surface that reports what the session is carrying has to be able
   * to say what asked for it.
   */
  packageAttribution?: Record<string, PackageAttribution>;
  /** Canonical identity shared by launch, sync, children, and reload. */
  compositionFingerprint?: string;
  profile?: string;
  profileEnvironment: Record<string, string>;
  skillDirectories: string[];
  agentDirectories: string[];
  additionalDirectories: string[];
  childExtensions: string[];
  pluginDirectories: string[];
  /** File-only authority that the Config core publishes to the session registry. */
  mcpProjection?: PoMcpProjection;
  mcpConfigPath?: string;
  personaFile?: string;
  /**
   * The active persona's presentation, carried here because the three surfaces
   * that need it share no transport: the cockpit reads journalled entries, the
   * voice worker reads config from disk, and the TUI reads the Effect snapshot.
   */
  profileIdentity?: PersonaIdentity;
  /** The active profile's TTS override, applied over `voice.autoCapture.tts`. */
  profileVoice?: PersonaVoiceOverride;
  allowProtectedWrites: boolean;
  agents: boolean;
  mcp: boolean;
}

export type DeepReadonly<TValue> = TValue extends (...args: never[]) => unknown
  ? TValue
  : TValue extends readonly (infer TItem)[]
    ? readonly DeepReadonly<TItem>[]
    : TValue extends object
      ? { readonly [TKey in keyof TValue]: DeepReadonly<TValue[TKey]> }
      : TValue;

export type PoHarnessContext = DeepReadonly<HarnessState>;

export interface PoConfigContext {
  readonly settings: DeepReadonly<PoConfig>;
  readonly harness: PoHarnessContext;
  /** A journal target awaiting explicit acknowledgement; the active harness remains above. */
  readonly pendingSelection?: DeepReadonly<PoConfigPendingSelection>;
  /** Whether the active harness does not yet match the pending target. */
  readonly requiresRelaunch: boolean;
  /**
   * The session journal's config overrides, already applied to `settings`. Kept beside them so every refresh of
   * the file layers puts the same overrides back on top.
   */
  readonly sessionOverrides?: DeepReadonly<SessionConfigOverrides>;
}

/** One session override: an allowlisted leaf key path and its value. Paths stay arrays because agent names hold dots. */
export interface SessionConfigOverride {
  readonly keyPath: readonly string[];
  readonly value: string | number | boolean | readonly string[];
}

/** The journal entry `po-config:session-overrides` holds; the latest valid entry on the branch wins whole. */
export interface SessionConfigOverrides {
  readonly version: 1;
  readonly entries: readonly SessionConfigOverride[];
}

/** A file-only loader; unlike the session config service it owns no live session snapshot. */
export interface IPoConfigLoader {
  load(repoRoot: string, homeDirectory?: string): PoConfig;
}

/** The session-owned configuration service bound under `PO_CONFIG_SERVICE`. */
export interface IPoConfigService {
  /** Identifies the currently published session service for stale-work fencing. */
  readonly generation: string;
  /** Returns the immutable snapshot currently visible to consumers. */
  getSnapshot(): PoConfigContext;
  /** Atomically replaces the immutable live snapshot after a successful transition. */
  replaceSnapshot(snapshot: PoConfigContext): PoConfigContext;
  /**
   * The current snapshot, then each replacement. Latest-only: a slow consumer skips to the newest
   * snapshot instead of buffering every revision.
   */
  changes(): Stream.Stream<PoConfigContext>;
}

/** Which file the effective value for a key came from, or that no file set it. */
export type ConfigValueOrigin = 'host' | 'repository' | 'default';

/** One of the two config files, as a settings surface needs to see it. */
export interface PoConfigLayer {
  filePath: string;
  exists: boolean;
  /**
   * sha256 of the file's bytes, empty when absent. The token a write proves
   * itself with: the writer is torn-read safe but not lost-update safe, so a
   * caller that read a file and then writes it should say which bytes it read.
   */
  hash: string;
  /** Dotted key paths this file actually sets, leaves only. */
  keys: readonly string[];
}

/**
 * The two config files kept apart, alongside the merge every consumer sees.
 *
 * `readPoConfig` flattens global and repository into one object, which is all
 * the runtime needs and not enough for a settings surface: a value that is set
 * in both files looks identical to one set in neither, so an editor cannot say
 * where a value came from, and offers a write that the merge may then ignore.
 */
export interface PoConfigLayers {
  /** Named with the suffix because a bare `global` reads as the process global. */
  globalFile: PoConfigLayer;
  repositoryFile: PoConfigLayer;
  /**
   * The cached issuer-global settings beneath the host file, portable keys only. Present only when the
   * reader opted in, so consumers that never asked keep seeing two layers.
   */
  globalSettingsFile?: PoConfigLayer;
  effective: PoConfig;
  /** Where the effective value at this key path came from. */
  originOf(keyPath: readonly string[]): ConfigValueOrigin;
  /** True when the effective value at this key path came from the Global layer, which `originOf` reports as `default`. */
  fromGlobal(keyPath: readonly string[]): boolean;
  /** The effective value at this key path, or undefined when nothing set it. */
  valueAt(keyPath: readonly string[]): unknown;
}

/**
 * One tolerated problem found while reading a config file.
 *
 * Carries the file it came from because a lenient load merges the global and
 * repository files, and "unsupported field: voice.engine" is unactionable
 * without saying which of the two declared it.
 */
export interface ConfigDiagnostic {
  filePath: string;
  /** Dotted path to the offending key, for example `voice.recorder.typo`. */
  path: string;
  message: string;
  /**
   * What went wrong: a key the schema does not know, a value it rejects, or a key declared in a layer that may not
   * carry it. Optional so diagnostics written before the field existed still type-check.
   */
  kind?: ConfigDiagnosticKind;
}

export type ConfigDiagnosticKind = 'unknown-key' | 'invalid-value' | 'scope';

/**
 * The config layers, lowest precedence first after built-in defaults: the member's portable `global` settings, the
 * host `config.yaml`, the workspace `.po/config.yaml`, and the session journal's overrides.
 */
export type ConfigLayerName = 'global' | 'host' | 'workspace' | 'session';

/** Opts a parse into collecting unknown keys instead of throwing on them. */
export interface LenientParseOptions {
  lenient: true;
}

/** What a lenient parse returns in place of a bare config. */
export interface LenientParseResult {
  config: PoConfig;
  diagnostics: ConfigDiagnostic[];
}

/** A single saved file. Missing text is distinct from an empty file for edit conflicts. */
export interface SavedConfigSource {
  readonly path: string;
  readonly text: string | undefined;
  readonly settings: PoConfig;
}

export interface HostConfigService {
  readonly path: string;
  read(options?: { lenient?: boolean }): Promise<SavedConfigSource>;
  /** Portable issuer settings beneath the host file, never host authority. */
  readonly global: () => Promise<string>;
}

export interface ConfigPreview {
  readonly scope: 'host' | 'workspace';
  readonly text: string;
}

export interface WorkspaceConfigService {
  /** Only the admitting host may grant authority to override review features. */
  readonly reviewFeaturesTrusted?: boolean;
  readonly path: string;
  read(options?: { lenient?: boolean }): Promise<SavedConfigSource>;
  /** Apply normal precedence, optionally previewing an unsaved replacement for one layer. */
  merged(override?: ConfigPreview): Promise<PoConfig>;
}
