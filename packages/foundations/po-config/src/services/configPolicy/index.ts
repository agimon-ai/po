import { PO_LOG_LEVELS, parsePoLogLevel } from '@agimon-ai/po-contract/observability';
import { isPortableConfigKey, nonPortableConfigKeys } from '@agimon-ai/po-core';
import { isModelTierName, MODEL_CHOICE_TIERS } from '@agimon-ai/po-core/modelTiers';
import { marketplaceOrigin } from '@agimon-ai/po-core/verifiedArchive';
import { Console, Context, Effect, References } from 'effect';
import { parse as parseYaml } from 'yaml';

import { PoConfigScopeError } from '../../dataTypes/configErrors';
import type {
  AutocompactModeConfig,
  AutocompactOverrideConfig,
  AutocompactThresholdConfig,
  BrowseConfig,
  CacheConfig,
  ComputerUseConfig,
  IosConfig,
  DesktopEnvironmentConfig,
  ProfileMemoryConfig,
  ModelsConfig,
  ModelTiersConfig,
  ProvidersConfig,
  ArtifactsConfig,
  CanvasConfig,
  WorkflowsConfig,
  NotificationsAlertsConfig,
  NotificationsConfig,
  PromptOverrideConfig,
  PoReviewConfig,
  SubagentsConfig,
  ConfigDiagnostic,
  ConfigLayerName,
  PoConfig,
  PoSelectionConfig,
  EditorConfig,
  LenientParseOptions,
  LenientParseResult,
  PlanningAgentConfig,
  PlanningModeConfig,
  PlanningModeDefinition,
  PlanningThinkingLevel,
  ProjectTrust,
  ResolvedVoiceConfig,
  RunnerConfig,
  VoiceAdapterConfig,
  VoiceAutoCaptureConfig,
  VoiceConfig,
  VoiceEngine,
  VoiceMode,
  VoiceModelConfig,
  VoiceTtsConfig,
  VoiceTtsEngine,
  WakeConfig,
  WakeEvaluatorConfig,
  WakePlannerConfig,
  WorkspaceCacheConfig,
  WorkspaceDeclaration,
} from '../../types/config';
import type { PersonaVoiceOverride } from '../../types/profiles';
import { parseDatabaseConfig } from '../databaseConfig';

const DEFAULT_PROJECT_TRUST: ProjectTrust = 'ask';
const DEFAULT_VOICE_MODE: VoiceMode = 'legacy';
const DEFAULT_VOICE_ENGINE: VoiceEngine = 'auto';
const DEFAULT_VOICE_LANGUAGE = 'auto';
const DEFAULT_RECORDER_DEVICE = 'none:default';
const ROOT_KEYS = [
  'marketplace',
  'database',
  'server',
  'modes',
  'computerUse',
  'desktopEnvironment',
  'profileMemory',
  'models',
  'providers',
  'review',
  'subagents',
  'projectTrust',
  'workspaces',
  'artifacts',
  'canvas',
  'workflows',
  'notifications',
  'cache',
  'editor',
  'browse',
  'ios',
  'runner',
  'voice',
  'selection',
  'web',
  'native',
  'prompts',
  'wake',
] as const;
const ARTIFACTS_KEYS = ['parent'] as const;
const CANVAS_KEYS = ['directory'] as const;
const CACHE_KEYS = ['workspace'] as const;
const CACHE_WORKSPACE_KEYS = ['maxBytes', 'maxObjectBytes', 'idleTtlDays'] as const;
const MIN_CACHE_OBJECT_BYTES = 1024;
const MIN_CACHE_IDLE_TTL_DAYS = 1;
const MAX_CACHE_IDLE_TTL_DAYS = 365;
const WORKFLOWS_KEYS = ['recovery'] as const;
const WORKFLOWS_RECOVERY_KEYS = ['checkEdits'] as const;
const NOTIFICATIONS_KEYS = [
  'idleCheck',
  'idleCheckModel',
  'idleCheckThinking',
  'idleCheckDelaySeconds',
  'idleCard',
  'alerts',
] as const;
const NOTIFICATIONS_ALERTS_KEYS = ['approvals', 'input', 'finished'] as const;
const CANVAS_ARTIFACT_PREFIX = 'artifact:';
const WORKSPACE_KEYS = ['name', 'instructions'] as const;
const BROWSE_KEYS = ['engine', 'fallback'] as const;
export const PO_BROWSE_ENGINES = ['cloak', 'chrome-for-testing'] as const;
export const PO_BROWSE_FALLBACKS = ['none', 'chrome-for-testing'] as const;
const IOS_KEYS = ['pool', 'helperPath', 'device'] as const;
const IOS_POOL_KEYS = [
  'minBooted',
  'maxBooted',
  'maxDevices',
  'idleShutdownMinutes',
  'waitTimeoutSeconds',
  'deviceType',
  'runtime',
] as const;
const IOS_DEVICE_KEYS = ['developmentTeam', 'availability'] as const;
const SELECTION_KEYS = ['preset', 'domains', 'profile'] as const;
const MODE_KEYS = ['planning', 'autocompact'] as const;
const PLANNING_KEYS = ['main', 'subagents', 'plansDirectory', 'modes'] as const;
const PLANNING_MODE_KEYS = ['label', 'description', 'brief'] as const;
const AGENT_KEYS = ['model', 'thinking'] as const;
const AUTOCOMPACT_KEYS = ['enabled', 'model', 'thinking', 'thresholds', 'overrides', 'assistantIdleMinutes'] as const;
const AUTOCOMPACT_THRESHOLD_KEYS = ['pass1', 'pass2', 'pass3'] as const;
const AUTOCOMPACT_OVERRIDE_KEYS = ['model', 'tokens'] as const;
const COMPUTER_USE_KEYS = ['enabled', 'liveDesktop'] as const;
const LIVE_DESKTOP_KEYS = ['enabled', 'vision', 'control', 'hybridInput', 'defaultRetention', 'cursorSpeed'] as const;
const DESKTOP_ENVIRONMENT_KEYS = ['inherit', 'exclude', 'includeOnly', 'set'] as const;
const ENVIRONMENT_VARIABLE_NAME = /^[A-Za-z_][A-Za-z0-9_]*$/u;
const PROFILE_MEMORY_KEYS = ['automatic'] as const;
const SUBAGENTS_KEYS = ['model', 'thinking', 'fallbackModels', 'excludeTools', 'agents'] as const;
/** A pass that fires below this is noise; one above it never fires before Pi compacts natively. */
const MIN_AUTOCOMPACT_RATIO = 0.05;
const MAX_AUTOCOMPACT_RATIO = 0.99;
/**
 * A checkpoint at zero tokens fires before the session has said anything. There is
 * deliberately no ceiling: the package takes the lower of the ratio and the token
 * value, so one larger than the window is inert rather than dangerous.
 */
const MIN_AUTOCOMPACT_TOKENS = 1;
const EDITOR_KEYS = ['command'] as const;
const VOICE_KEYS = ['mode', 'engine', 'language', 'recorder', 'adapters', 'autoCapture', 'live'] as const;
/** `orchestrator` configured the removed Voice conversation; it stays accepted so older files still load, and is ignored. */
const VOICE_LIVE_KEYS = [
  'provider',
  'realtimeModel',
  'screenPlanner',
  'visionModel',
  'fastModel',
  'fastModel2',
  'fastModel3',
  'voice',
  'model',
  'orchestrator',
] as const;
const LIVE_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]*$/u;
const MAX_LIVE_MODEL_LENGTH = 64;
/** A tier name, or provider/model-id with an optional thinking level. */
const FAST_MODEL_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:/@+-]{0,199}$/u;
const RECORDER_KEYS = ['binary', 'device'] as const;
const WHISPER_CPP_ENGINE = 'whisper-cpp' as const;
const OPENAI_WHISPER_ENGINE = 'openai-whisper' as const;
const MLX_WHISPER_ENGINE = 'mlx-whisper' as const;
const MACOS_SAY_TTS_ENGINE = 'macos-say' as const;
const ADAPTERS_KEYS = [WHISPER_CPP_ENGINE, OPENAI_WHISPER_ENGINE, MLX_WHISPER_ENGINE] as const;
const ADAPTER_KEYS = ['binary', 'model'] as const;
const MODEL_KEYS = ['path', 'id'] as const;
const AUTO_CAPTURE_KEYS = [
  'model',
  'startPhrases',
  'stopPhrases',
  'composeOpenPhrases',
  'composeSendPhrases',
  'composeCancelPhrases',
  'utteranceIdleMs',
  'composeUtteranceIdleMs',
  'composeNudgeMs',
  'transcriptionTimeoutMs',
  'tts',
] as const;
const TTS_KEYS = ['engine', 'voice', 'rate'] as const;
const DEFAULT_UTTERANCE_IDLE_MS = 3_000;
const MIN_UTTERANCE_IDLE_MS = 1_500;
const MAX_UTTERANCE_IDLE_MS = 10_000;
/**
 * The endpoint window used while a composition draft is collecting.
 *
 * Shorter than `utteranceIdleMs` on purpose. A turn produces exactly one transcript, so
 * with the ordinary ~3 s window a short command spoken after a brief pause arrives glued
 * to the end of the preceding sentence and can never be read as a command. Roughly twice
 * the VAD's own 600 ms trailing-silence window: long enough that ordinary speech rhythm
 * does not split a sentence, short enough that a deliberate pause does. Over-splitting is
 * harmless here and only here, because draft segments are joined back together with a
 * space.
 */
const DEFAULT_COMPOSE_UTTERANCE_IDLE_MS = 1_200;
const MIN_COMPOSE_UTTERANCE_IDLE_MS = 800;
const MAX_COMPOSE_UTTERANCE_IDLE_MS = 3_000;
/** Silence before Voice reminds the user a draft is still open. `0` disables it. */
const DEFAULT_COMPOSE_NUDGE_MS = 10_000;
const MIN_COMPOSE_NUDGE_MS = 5_000;
const MAX_COMPOSE_NUDGE_MS = 60_000;
/**
 * Defaults kept as lists so the phrases that shipped first keep working.
 *
 * `hey po` and `that's it` read as speech; `po prompt` and `po send` are what
 * existing users have in their fingers. Dropping the originals would break them for no
 * gain, and the cost of carrying both is two extra comparisons per command candidate.
 */
const DEFAULT_COMPOSE_OPEN_PHRASES = ['hey po', 'po prompt'] as const;
const DEFAULT_COMPOSE_SEND_PHRASES = ["that's it", 'po send'] as const;
const DEFAULT_COMPOSE_CANCEL_PHRASES = ['po cancel', 'scratch that'] as const;
const DEFAULT_TRANSCRIPTION_TIMEOUT_MS = 120_000;
const MIN_TRANSCRIPTION_TIMEOUT_MS = 1_000;
const MAX_TRANSCRIPTION_TIMEOUT_MS = 120_000;
const MAX_CONTROL_PHRASES = 16;
const MAX_CONTROL_PHRASE_LENGTH = 64;
const MAX_TTS_VOICE_LENGTH = 64;
const MIN_TTS_RATE = 80;
const MAX_TTS_RATE = 500;
/** `provider/model-id`, where the model id may itself contain slashes. */
export const MODEL_REFERENCE_PATTERN = /^[^/\s]+\/[^/\s]+(?:\/[^/\s]+)*$/u;
const PHRASE_PUNCTUATION_PATTERN = /[\p{P}\p{S}]+/gu;
/**
 * The accepted values, in the order a picker should offer them.
 *
 * Exported because the config UI has to offer exactly what the parser accepts,
 * and a second hand-written list in the contributing package would drift. The
 * validating Sets below are built from these for the same reason.
 */
export const PO_PLANNING_THINKING_LEVELS = ['off', 'minimal', 'low', 'medium', 'high', 'xhigh', 'max'] as const;
/** Custom plan mode limits. Labels and descriptions match po-mode's; 30 leaves room for the built-in in its 32-choice picker. */
export const PO_PLANNING_MODE_LIMITS = {
  idPattern: /^[a-z][a-z0-9-]{0,31}$/,
  reservedIds: ['normal'] as readonly string[],
  label: 48,
  description: 240,
  brief: 8 * 1024,
  count: 30,
} as const;
export const PO_VOICE_MODES = [DEFAULT_VOICE_MODE, 'live'] as const;
export const PO_VOICE_ENGINES = [
  DEFAULT_VOICE_ENGINE,
  WHISPER_CPP_ENGINE,
  OPENAI_WHISPER_ENGINE,
  MLX_WHISPER_ENGINE,
] as const;
export const PO_VOICE_TTS_ENGINES = [MACOS_SAY_TTS_ENGINE] as const;
/** Codex realtime V3 voices, from `codex-rs/protocol/src/protocol.rs` `RealtimeVoicesList::builtin()`. */
export const PO_VOICE_LIVE_VOICES = [
  'juniper',
  'maple',
  'spruce',
  'ember',
  'vale',
  'breeze',
  'arbor',
  'sol',
  'cove',
  'aube',
  'bubbie',
  'haetsal',
  'hanul',
  'himari',
  'leher',
  'miko',
  'neer',
  'porto',
  'rindo',
  'rio',
  'rivage',
  'selva',
  'sonna',
  'tinta',
  'viola',
] as const;

const THINKING_VALUES = new Set<PlanningThinkingLevel>(PO_PLANNING_THINKING_LEVELS);
const TRUST_VALUES = new Set<ProjectTrust>(['ask', 'always', 'never']);
const VOICE_MODE_VALUES = new Set<VoiceMode>(PO_VOICE_MODES);
const ENGINE_VALUES = new Set<VoiceEngine>(PO_VOICE_ENGINES);
const TTS_ENGINE_VALUES = new Set<VoiceTtsEngine>(PO_VOICE_TTS_ENGINES);
type ConfigObject = Record<string, unknown>;

function isObject(value: unknown): value is ConfigObject {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}
/**
 * One parse's mode and the problems it collected. Passed down every field parser in place of the bare file path,
 * so concurrent parses never share state. It is string-like on purpose: every existing error message interpolates
 * the source and keeps naming the file.
 */
export class ParseContext {
  readonly diagnostics: ConfigDiagnostic[] = [];
  constructor(
    readonly filePath: string,
    readonly lenient: boolean,
  ) {}
  toString(): string {
    return this.filePath;
  }
}
/** Where a parser reports from: a bare file path parses strictly, a ParseContext may collect problems instead. */
export type ConfigSource = string | ParseContext;

function lenientContext(source: ConfigSource): ParseContext | undefined {
  return typeof source !== 'string' && source.lenient ? source : undefined;
}
function sourcePath(source: ConfigSource): string {
  return typeof source === 'string' ? source : source.filePath;
}
/** Root keys already warned about, so a config read on every session start warns once per process. */
const warnedRootKeys = new Set<string>();

function assertKeys(value: ConfigObject, allowed: readonly string[], location: string, filePath: ConfigSource): void {
  const unknown = Object.keys(value).filter((key) => !allowed.includes(key));
  if (unknown.length === 0) return;
  const context = lenientContext(filePath);
  if (context !== undefined) {
    // Left on the object rather than deleted: every parser reads the fields it
    // knows by name, so an unknown sibling is already inert.
    for (const key of unknown) {
      context.diagnostics.push({
        filePath: context.filePath,
        path: location === 'root' ? key : `${location}.${key}`,
        message: `unsupported ${location} field`,
        kind: 'unknown-key',
      });
    }
    return;
  }
  const message = `Po config at ${sourcePath(filePath)} has unsupported ${location} field(s): ${unknown.join(', ')}`;
  // An unknown root key is usually a section from another Po version, so it must not stop a server or a write.
  // Nested unknown keys stay errors: inside a known section they are typos. `po doctor` still reports both.
  if (location !== 'root') throw new Error(message);
  if (warnedRootKeys.has(message)) return;
  warnedRootKeys.add(message);
  // Config parsing runs before the host logger exists. Keep this one-time notice on stderr.
  Effect.runSyncWith(Context.make(References.MinimumLogLevel, 'Info'))(
    Console.warn(`[po] ${message}; ignored. Run po doctor to check it.`),
  );
}
/**
 * Parses one field. A strict parse rethrows unchanged; a lenient one records the rejection against `location`
 * and leaves only that field out, so its valid siblings still load.
 */
function tolerate<T>(filePath: ConfigSource, location: string, parse: () => T): T | undefined {
  const context = lenientContext(filePath);
  if (context === undefined) return parse();
  try {
    return parse();
  } catch (error) {
    context.diagnostics.push({
      filePath: context.filePath,
      path: location,
      message: error instanceof Error ? error.message : String(error),
      kind: 'invalid-value',
    });
    return undefined;
  }
}
function optionalString(value: unknown, location: string, filePath: ConfigSource): string | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || value.trim().length === 0)
    throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be a non-empty string`);
  return value.trim();
}
function hasControlCharacters(value: string): boolean {
  for (const character of value) {
    const codePoint = character.codePointAt(0);
    if (codePoint !== undefined && (codePoint <= 0x1f || codePoint === 0x7f)) return true;
  }
  return false;
}
function boundedOptionalString(
  value: unknown,
  location: string,
  filePath: ConfigSource,
  maximumLength: number,
): string | undefined {
  const text = optionalString(value, location, filePath);
  if (!text) return undefined;
  if (text.length > maximumLength)
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires ${location} to be at most ${maximumLength} characters`,
    );
  if (hasControlCharacters(text))
    throw new Error(`Po config at ${sourcePath(filePath)} does not allow control characters in ${location}`);
  return text;
}
function parseModelReference(value: unknown, filePath: ConfigSource): string {
  const location = 'voice.autoCapture.model';
  const model = optionalString(value, location, filePath);
  if (!model || (!isModelTierName(model) && !MODEL_REFERENCE_PATTERN.test(model)))
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires ${location} to be a tier (${MODEL_CHOICE_TIERS.join(', ')}) or in provider/model-id form`,
    );
  return model;
}
function normalizeControlPhrase(value: string): string {
  return value
    .normalize('NFKC')
    .toLocaleLowerCase('en-US')
    .replace(PHRASE_PUNCTUATION_PATTERN, ' ')
    .replace(/\s+/gu, ' ')
    .trim();
}
function parseControlPhrases(value: unknown, location: string, filePath: ConfigSource): string[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.some((phrase) => typeof phrase !== 'string'))
    throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be an array of strings`);
  if (value.length > MAX_CONTROL_PHRASES)
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires ${location} to contain at most ${MAX_CONTROL_PHRASES} phrases`,
    );
  const phrases = value.map((phrase) => phrase.trim());
  const normalized = new Set<string>();
  for (const phrase of phrases) {
    if (phrase.length === 0)
      throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to contain non-empty strings`);
    if (phrase.length > MAX_CONTROL_PHRASE_LENGTH)
      throw new Error(
        `Po config at ${sourcePath(filePath)} requires ${location} phrases to be at most ${MAX_CONTROL_PHRASE_LENGTH} characters`,
      );
    if (hasControlCharacters(phrase))
      throw new Error(`Po config at ${sourcePath(filePath)} does not allow control characters in ${location}`);
    const key = normalizeControlPhrase(phrase);
    if (!key) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to contain words`);
    if (normalized.has(key))
      throw new Error(`Po config at ${sourcePath(filePath)} does not allow normalized duplicates in ${location}`);
    normalized.add(key);
  }
  return phrases;
}
function parseBoundedInteger(
  value: unknown,
  location: string,
  filePath: ConfigSource,
  minimum: number,
  maximum: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isInteger(value) || value < minimum || value > maximum)
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires ${location} to be an integer from ${minimum} to ${maximum}`,
    );
  return value;
}
/**
 * Rejects a phrase claimed by two control roles at once.
 *
 * Composition commands are adjudicated before stop phrases and before leading
 * start-phrase removal, so a phrase shared with a later role is not ambiguous, it is
 * silently unreachable. Without a screen there is nothing to show which role won.
 */
function assertDisjointPhrases(
  left: readonly string[] | undefined,
  right: readonly string[] | undefined,
  leftName: string,
  rightName: string,
  filePath: ConfigSource,
): void {
  const keys = new Set((left ?? []).map(normalizeControlPhrase));
  if ((right ?? []).some((phrase) => keys.has(normalizeControlPhrase(phrase))))
    throw new Error(
      `Po config at ${sourcePath(filePath)} does not allow a phrase in both ${leftName} and ${rightName}`,
    );
}
function parseTtsConfig(value: unknown, filePath: ConfigSource): VoiceTtsConfig {
  const location = 'voice.autoCapture.tts';
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be an object`);
  assertKeys(value, TTS_KEYS, location, filePath);
  if (typeof value.engine !== 'string' || !TTS_ENGINE_VALUES.has(value.engine as VoiceTtsEngine))
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires ${location}.engine to be one of: ${[...TTS_ENGINE_VALUES].join(', ')}`,
    );
  const voice = boundedOptionalString(value.voice, `${location}.voice`, filePath, MAX_TTS_VOICE_LENGTH);
  const rate = value.rate;
  if (
    rate !== undefined &&
    (typeof rate !== 'number' || !Number.isInteger(rate) || rate < MIN_TTS_RATE || rate > MAX_TTS_RATE)
  ) {
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires ${location}.rate to be an integer from ${MIN_TTS_RATE} to ${MAX_TTS_RATE}`,
    );
  }
  return {
    engine: value.engine as VoiceTtsEngine,
    ...(voice ? { voice } : {}),
    ...(rate === undefined ? {} : { rate }),
  };
}
function parseAutoCapture(value: unknown, filePath: ConfigSource): VoiceAutoCaptureConfig | undefined {
  if (value === undefined) return undefined;
  const location = 'voice.autoCapture';
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be an object`);
  assertKeys(value, AUTO_CAPTURE_KEYS, location, filePath);
  const startPhrases = parseControlPhrases(value.startPhrases, `${location}.startPhrases`, filePath);
  const stopPhrases = parseControlPhrases(value.stopPhrases, `${location}.stopPhrases`, filePath);
  const composeOpenPhrases = parseControlPhrases(value.composeOpenPhrases, `${location}.composeOpenPhrases`, filePath);
  const composeSendPhrases = parseControlPhrases(value.composeSendPhrases, `${location}.composeSendPhrases`, filePath);
  const composeCancelPhrases = parseControlPhrases(
    value.composeCancelPhrases,
    `${location}.composeCancelPhrases`,
    filePath,
  );
  const utteranceIdleMs = parseBoundedInteger(
    value.utteranceIdleMs,
    `${location}.utteranceIdleMs`,
    filePath,
    MIN_UTTERANCE_IDLE_MS,
    MAX_UTTERANCE_IDLE_MS,
  );
  const composeUtteranceIdleMs = parseBoundedInteger(
    value.composeUtteranceIdleMs,
    `${location}.composeUtteranceIdleMs`,
    filePath,
    MIN_COMPOSE_UTTERANCE_IDLE_MS,
    MAX_COMPOSE_UTTERANCE_IDLE_MS,
  );
  // Zero is the documented off switch, so it is accepted outside the range rather than
  // forcing a separate boolean that could disagree with the interval.
  const composeNudgeMs =
    value.composeNudgeMs === 0
      ? 0
      : parseBoundedInteger(
          value.composeNudgeMs,
          `${location}.composeNudgeMs`,
          filePath,
          MIN_COMPOSE_NUDGE_MS,
          MAX_COMPOSE_NUDGE_MS,
        );
  const transcriptionTimeoutMs = parseBoundedInteger(
    value.transcriptionTimeoutMs,
    `${location}.transcriptionTimeoutMs`,
    filePath,
    MIN_TRANSCRIPTION_TIMEOUT_MS,
    MAX_TRANSCRIPTION_TIMEOUT_MS,
  );
  assertDisjointPhrases(startPhrases, stopPhrases, 'startPhrases', 'stopPhrases', filePath);
  // `composeOpenPhrases` may overlap `startPhrases`: addressing the agent and opening a
  // draft are the same gesture, composition is adjudicated first, and the shipped
  // defaults deliberately share `hey po`.
  assertDisjointPhrases(
    composeSendPhrases,
    composeCancelPhrases,
    'composeSendPhrases',
    'composeCancelPhrases',
    filePath,
  );
  assertDisjointPhrases(composeOpenPhrases, composeSendPhrases, 'composeOpenPhrases', 'composeSendPhrases', filePath);
  assertDisjointPhrases(
    composeOpenPhrases,
    composeCancelPhrases,
    'composeOpenPhrases',
    'composeCancelPhrases',
    filePath,
  );
  assertDisjointPhrases(stopPhrases, composeSendPhrases, 'stopPhrases', 'composeSendPhrases', filePath);
  assertDisjointPhrases(stopPhrases, composeCancelPhrases, 'stopPhrases', 'composeCancelPhrases', filePath);
  return {
    ...(value.model === undefined ? {} : { model: parseModelReference(value.model, filePath) }),
    ...(startPhrases ? { startPhrases } : {}),
    ...(stopPhrases ? { stopPhrases } : {}),
    ...(composeOpenPhrases ? { composeOpenPhrases } : {}),
    ...(composeSendPhrases ? { composeSendPhrases } : {}),
    ...(composeCancelPhrases ? { composeCancelPhrases } : {}),
    ...(utteranceIdleMs === undefined ? {} : { utteranceIdleMs }),
    ...(composeUtteranceIdleMs === undefined ? {} : { composeUtteranceIdleMs }),
    ...(composeNudgeMs === undefined ? {} : { composeNudgeMs }),
    ...(transcriptionTimeoutMs === undefined ? {} : { transcriptionTimeoutMs }),
    tts: parseTtsConfig(value.tts, filePath),
  };
}
function parseThinking(value: unknown, location: string, filePath: ConfigSource): PlanningThinkingLevel | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !THINKING_VALUES.has(value as PlanningThinkingLevel)) {
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires ${location} to be one of: ${[...THINKING_VALUES].join(', ')}`,
    );
  }
  return value as PlanningThinkingLevel;
}
function parseAgent(value: unknown, location: string, filePath: ConfigSource): PlanningAgentConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be an object`);
  assertKeys(value, AGENT_KEYS, location, filePath);
  const thinking = parseThinking(value.thinking, `${location}.thinking`, filePath);
  const model = optionalString(value.model, `${location}.model`, filePath);
  return { ...(model ? { model } : {}), ...(thinking ? { thinking } : {}) };
}
/**
 * A flag the cockpit can write.
 *
 * The settings page writes strings and nothing else, so `'true'` has to mean
 * what a hand-edited `true` means. Anything else is rejected rather than
 * treated as false, because a typo that silently disables a feature is the
 * worst reading of it.
 */
function parseFlexibleBoolean(value: unknown, location: string, filePath: ConfigSource): boolean | undefined {
  if (value === undefined) return undefined;
  if (typeof value === 'boolean') return value;
  if (value === 'true') return true;
  if (value === 'false') return false;
  throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be true or false`);
}
/** Same story as the flag: a number, or the string form the settings page writes. */
function parseFlexibleRatio(value: unknown, location: string, filePath: ConfigSource): number | undefined {
  if (value === undefined) return undefined;
  const ratio = typeof value === 'string' ? Number(value.trim()) : value;
  if (
    typeof ratio !== 'number' ||
    !Number.isFinite(ratio) ||
    ratio < MIN_AUTOCOMPACT_RATIO ||
    ratio > MAX_AUTOCOMPACT_RATIO
  ) {
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires ${location} to be a number from ${MIN_AUTOCOMPACT_RATIO} to ${MAX_AUTOCOMPACT_RATIO}`,
    );
  }
  return ratio;
}
function parseAutocompactThresholds(
  value: unknown,
  location: string,
  filePath: ConfigSource,
): AutocompactThresholdConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be an object`);
  assertKeys(value, AUTOCOMPACT_THRESHOLD_KEYS, location, filePath);
  const pass1 = parseFlexibleRatio(value.pass1, `${location}.pass1`, filePath);
  const pass2 = parseFlexibleRatio(value.pass2, `${location}.pass2`, filePath);
  const pass3 = parseFlexibleRatio(value.pass3, `${location}.pass3`, filePath);
  return {
    ...(pass1 === undefined ? {} : { pass1 }),
    ...(pass2 === undefined ? {} : { pass2 }),
    ...(pass3 === undefined ? {} : { pass3 }),
  };
}
/** Absolute token counts, unlike the ratios, are only ever written by hand, so no string form is accepted. */
function parseAutocompactTokenCount(value: unknown, location: string, filePath: ConfigSource): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < MIN_AUTOCOMPACT_TOKENS)
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires ${location} to be an integer of at least ${MIN_AUTOCOMPACT_TOKENS}`,
    );
  return value;
}
function parseAutocompactOverrideEntry(
  value: unknown,
  location: string,
  filePath: ConfigSource,
): AutocompactOverrideConfig {
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be an object`);
  assertKeys(value, AUTOCOMPACT_OVERRIDE_KEYS, location, filePath);
  const model = optionalString(value.model, `${location}.model`, filePath);
  if (!model) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location}.model`);
  if (!isObject(value.tokens))
    throw new Error(`Po config at ${sourcePath(filePath)} requires ${location}.tokens to be an object`);
  assertKeys(value.tokens, AUTOCOMPACT_THRESHOLD_KEYS, `${location}.tokens`, filePath);
  const pass1 = parseAutocompactTokenCount(value.tokens.pass1, `${location}.tokens.pass1`, filePath);
  const pass2 = parseAutocompactTokenCount(value.tokens.pass2, `${location}.tokens.pass2`, filePath);
  const pass3 = parseAutocompactTokenCount(value.tokens.pass3, `${location}.tokens.pass3`, filePath);
  // An entry that pins nothing is a typo rather than a way to say "leave this model alone":
  // omitting the entry already does that, and a silent no-op reads like the override worked.
  if (pass1 === undefined && pass2 === undefined && pass3 === undefined)
    throw new Error(`Po config at ${sourcePath(filePath)} requires one of ${location}.tokens.pass1, pass2, or pass3`);
  return {
    model,
    tokens: {
      ...(pass1 === undefined ? {} : { pass1 }),
      ...(pass2 === undefined ? {} : { pass2 }),
      ...(pass3 === undefined ? {} : { pass3 }),
    },
  };
}
function parseAutocompactOverrides(
  value: unknown,
  location: string,
  filePath: ConfigSource,
): AutocompactOverrideConfig[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be a list`);
  return value.map((entry, index) => parseAutocompactOverrideEntry(entry, `${location}[${index}]`, filePath));
}
export function parseAutocompactModeConfig(
  value: unknown,
  filePath: ConfigSource,
  location = 'modes.autocompact',
): AutocompactModeConfig {
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be an object`);
  assertKeys(value, AUTOCOMPACT_KEYS, location, filePath);
  const enabled = parseFlexibleBoolean(value.enabled, `${location}.enabled`, filePath);
  const model = optionalString(value.model, `${location}.model`, filePath);
  const thinking = parseThinking(value.thinking, `${location}.thinking`, filePath);
  const thresholds = parseAutocompactThresholds(value.thresholds, `${location}.thresholds`, filePath);
  const overrides = parseAutocompactOverrides(value.overrides, `${location}.overrides`, filePath);
  const rawIdleMinutes = value.assistantIdleMinutes;
  const assistantIdleMinutes = parseBoundedInteger(
    typeof rawIdleMinutes === 'string' && /^\d+$/u.test(rawIdleMinutes.trim())
      ? Number(rawIdleMinutes)
      : rawIdleMinutes,
    `${location}.assistantIdleMinutes`,
    filePath,
    1,
    10_080,
  );
  return {
    ...(enabled === undefined ? {} : { enabled }),
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    ...(thresholds ? { thresholds } : {}),
    ...(overrides ? { overrides } : {}),
    ...(assistantIdleMinutes === undefined ? {} : { assistantIdleMinutes }),
  };
}
function parsePlanningModeDefinition(value: unknown, location: string, filePath: ConfigSource): PlanningModeDefinition {
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be an object`);
  assertKeys(value, PLANNING_MODE_KEYS, location, filePath);
  const label = boundedOptionalString(value.label, `${location}.label`, filePath, PO_PLANNING_MODE_LIMITS.label);
  if (!label) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location}.label`);
  const description = boundedOptionalString(
    value.description,
    `${location}.description`,
    filePath,
    PO_PLANNING_MODE_LIMITS.description,
  );
  // The brief is multiline prose, so only its size is bounded, in UTF-8 bytes as the file stores it.
  const brief = optionalString(value.brief, `${location}.brief`, filePath);
  if (!brief) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location}.brief`);
  if (new TextEncoder().encode(brief).length > PO_PLANNING_MODE_LIMITS.brief)
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires ${location}.brief to be at most ${PO_PLANNING_MODE_LIMITS.brief} bytes`,
    );
  return { label, ...(description ? { description } : {}), brief };
}
function parsePlanningModes(
  value: unknown,
  location: string,
  filePath: ConfigSource,
): Record<string, PlanningModeDefinition> | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be an object`);
  const ids = Object.keys(value);
  if (ids.length > PO_PLANNING_MODE_LIMITS.count)
    throw new Error(`Po config at ${sourcePath(filePath)} allows at most ${PO_PLANNING_MODE_LIMITS.count} ${location}`);
  const modes: Record<string, PlanningModeDefinition> = {};
  for (const id of ids) {
    if (!PO_PLANNING_MODE_LIMITS.idPattern.test(id))
      throw new Error(
        `Po config at ${sourcePath(filePath)} has invalid ${location} id '${id}': use lowercase letters, digits and dashes`,
      );
    if (PO_PLANNING_MODE_LIMITS.reservedIds.includes(id))
      throw new Error(`Po config at ${sourcePath(filePath)} cannot redefine the built-in plan mode '${id}'`);
    modes[id] = parsePlanningModeDefinition(value[id], `${location}.${id}`, filePath);
  }
  return modes;
}
export function parsePlanningModeConfig(
  value: unknown,
  filePath: ConfigSource,
  location = 'modes.planning',
): PlanningModeConfig {
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be an object`);
  assertKeys(value, PLANNING_KEYS, location, filePath);
  const modes = parsePlanningModes(value.modes, `${location}.modes`, filePath);
  return {
    main: parseAgent(value.main, `${location}.main`, filePath),
    subagents: parseAgent(value.subagents, `${location}.subagents`, filePath),
    plansDirectory: optionalString(value.plansDirectory, `${location}.plansDirectory`, filePath),
    ...(modes ? { modes } : {}),
  };
}
function parseModel(value: unknown, location: string, filePath: ConfigSource, allowId: boolean): VoiceModelConfig {
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be an object`);
  assertKeys(value, MODEL_KEYS, location, filePath);
  const modelPath = optionalString(value.path, `${location}.path`, filePath);
  const id = optionalString(value.id, `${location}.id`, filePath);
  if (Boolean(modelPath) === Boolean(id))
    throw new Error(`Po config at ${sourcePath(filePath)} requires exactly one of ${location}.path or ${location}.id`);
  if (id && !allowId)
    throw new Error(`Po config at ${sourcePath(filePath)} does not support ${location}.id for whisper-cpp`);
  return { ...(modelPath ? { path: modelPath } : {}), ...(id ? { id } : {}) };
}
function parseAdapter(
  value: unknown,
  location: string,
  filePath: ConfigSource,
  allowId: boolean,
): VoiceAdapterConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be an object`);
  assertKeys(value, ADAPTER_KEYS, location, filePath);
  const binary = optionalString(value.binary, `${location}.binary`, filePath);
  return { ...(binary ? { binary } : {}), model: parseModel(value.model, `${location}.model`, filePath, allowId) };
}
function parseVoice(value: unknown, filePath: ConfigSource): VoiceConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires voice to be an object`);
  assertKeys(value, VOICE_KEYS, 'voice', filePath);
  const result: VoiceConfig = {};
  if (value.mode !== undefined) {
    if (typeof value.mode !== 'string' || !VOICE_MODE_VALUES.has(value.mode as VoiceMode))
      throw new Error(
        `Po config at ${sourcePath(filePath)} requires voice.mode to be one of: ${[...VOICE_MODE_VALUES].join(', ')}`,
      );
    result.mode = value.mode as VoiceMode;
  }
  if (value.engine !== undefined) {
    if (typeof value.engine !== 'string' || !ENGINE_VALUES.has(value.engine as VoiceEngine))
      throw new Error(
        `Po config at ${sourcePath(filePath)} requires voice.engine to be one of: ${[...ENGINE_VALUES].join(', ')}`,
      );
    result.engine = value.engine as VoiceEngine;
  }
  const language = optionalString(value.language, 'voice.language', filePath);
  if (language) result.language = language;
  if (value.recorder !== undefined) {
    if (!isObject(value.recorder))
      throw new Error(`Po config at ${sourcePath(filePath)} requires voice.recorder to be an object`);
    assertKeys(value.recorder, RECORDER_KEYS, 'voice.recorder', filePath);
    result.recorder = {};
    const binary = optionalString(value.recorder.binary, 'voice.recorder.binary', filePath);
    const device = optionalString(value.recorder.device, 'voice.recorder.device', filePath);
    if (binary) result.recorder.binary = binary;
    if (device) result.recorder.device = device;
  }
  if (value.adapters !== undefined) {
    if (!isObject(value.adapters))
      throw new Error(`Po config at ${sourcePath(filePath)} requires voice.adapters to be an object`);
    assertKeys(value.adapters, ADAPTERS_KEYS, 'voice.adapters', filePath);
    result.adapters = {
      [WHISPER_CPP_ENGINE]: parseAdapter(
        value.adapters[WHISPER_CPP_ENGINE],
        `voice.adapters.${WHISPER_CPP_ENGINE}`,
        filePath,
        false,
      ),
      [OPENAI_WHISPER_ENGINE]: parseAdapter(
        value.adapters[OPENAI_WHISPER_ENGINE],
        `voice.adapters.${OPENAI_WHISPER_ENGINE}`,
        filePath,
        true,
      ),
      [MLX_WHISPER_ENGINE]: parseAdapter(
        value.adapters[MLX_WHISPER_ENGINE],
        `voice.adapters.${MLX_WHISPER_ENGINE}`,
        filePath,
        true,
      ),
    };
  }
  const autoCapture = parseAutoCapture(value.autoCapture, filePath);
  if (autoCapture) result.autoCapture = autoCapture;
  const live = parseVoiceLive(value.live, filePath);
  if (live) result.live = live;
  return result;
}
function liveChoice<T extends string>(
  value: unknown,
  allowed: readonly T[],
  location: string,
  filePath: ConfigSource,
): T | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'string' || !allowed.includes(value as T))
    throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be one of: ${allowed.join(', ')}`);
  return value as T;
}
function parseVoiceLive(value: unknown, filePath: ConfigSource): VoiceConfig['live'] {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires voice.live to be an object`);
  assertKeys(value, VOICE_LIVE_KEYS, 'voice.live', filePath);
  const result: NonNullable<VoiceConfig['live']> = {
    provider:
      liveChoice(value.provider, ['auto', 'openai-realtime', 'codex-hybrid'], 'voice.live.provider', filePath) ??
      'codex-hybrid',
    realtimeModel: 'gpt-realtime-2.1',
    screenPlanner: parseFlexibleBoolean(value.screenPlanner, 'voice.live.screenPlanner', filePath) ?? false,
    visionModel:
      liveChoice(value.visionModel, ['gpt-6.1-terra', 'gpt-6-luna'], 'voice.live.visionModel', filePath) ??
      'gpt-6.1-terra',
  };
  const voice = liveChoice(value.voice, PO_VOICE_LIVE_VOICES, 'voice.live.voice', filePath);
  if (voice !== undefined) result.voice = voice;
  for (const key of ['model', 'realtimeModel'] as const) {
    const model = value[key];
    if (model === undefined) continue;
    if (typeof model !== 'string' || model.length > MAX_LIVE_MODEL_LENGTH || !LIVE_MODEL_PATTERN.test(model))
      throw new Error(
        `Po config at ${sourcePath(filePath)} requires voice.live.${key} to be a model id of at most ${MAX_LIVE_MODEL_LENGTH} letters, digits, dots, colons, underscores or dashes`,
      );
    result[key] = model;
  }
  for (const key of ['fastModel', 'fastModel2', 'fastModel3'] as const) {
    const model = value[key];
    if (model === undefined || model === '') continue;
    if (typeof model !== 'string' || !FAST_MODEL_PATTERN.test(model))
      throw new Error(
        `Po config at ${sourcePath(filePath)} requires voice.live.${key} to be a provider/model id or a model tier`,
      );
    result[key] = model;
  }
  return result;
}
function parseSelection(value: unknown, filePath: ConfigSource): PoSelectionConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires selection to be an object`);
  const retiredKey = 'majorMode'; // retired-name
  if (Object.hasOwn(value, retiredKey)) {
    throw new Error(`Po config at ${sourcePath(filePath)}: selection.majorMode was renamed to selection.preset.`); // retired-name
  }
  assertKeys(value, SELECTION_KEYS, 'selection', filePath);
  const domains = value.domains;
  if (domains !== undefined && (!Array.isArray(domains) || domains.some((name) => typeof name !== 'string'))) {
    throw new Error(`Po config at ${sourcePath(filePath)} requires selection.domains to be an array of strings`);
  }
  return {
    preset: optionalString(value.preset, 'selection.preset', filePath),
    // An empty list is meaningful: it selects no content domains at all.
    domains: domains as string[] | undefined,
    profile: optionalString(value.profile, 'selection.profile', filePath),
  };
}
function parseEditor(value: unknown, filePath: ConfigSource): EditorConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires editor to be an object`);
  assertKeys(value, EDITOR_KEYS, 'editor', filePath);
  return { command: optionalString(value.command, 'editor.command', filePath) };
}
function parseBrowse(value: unknown, filePath: ConfigSource): BrowseConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires browse to be an object`);
  assertKeys(value, BROWSE_KEYS, 'browse', filePath);
  const pick = <T extends string>(key: string, allowed: readonly T[]): T | undefined => {
    const raw = value[key];
    if (raw === undefined) return undefined;
    if (typeof raw !== 'string' || !allowed.includes(raw as T))
      throw new Error(
        `Po config at ${sourcePath(filePath)} requires browse.${key} to be one of: ${allowed.join(', ')}`,
      );
    return raw as T;
  };
  const engine = pick('engine', PO_BROWSE_ENGINES);
  const fallback = pick('fallback', PO_BROWSE_FALLBACKS);
  return { ...(engine ? { engine } : {}), ...(fallback ? { fallback } : {}) };
}
function parseMinimumInteger(
  value: unknown,
  location: string,
  filePath: ConfigSource,
  minimum: number,
): number | undefined {
  if (value === undefined) return undefined;
  if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < minimum)
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires ${location} to be an integer of at least ${minimum}`,
    );
  return value;
}
function parseIosPool(value: unknown, filePath: ConfigSource): IosConfig['pool'] {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires ios.pool to be an object`);
  assertKeys(value, IOS_POOL_KEYS, 'ios.pool', filePath);
  const pool: NonNullable<IosConfig['pool']> = {};
  const integer = (
    key: 'minBooted' | 'maxBooted' | 'maxDevices' | 'idleShutdownMinutes' | 'waitTimeoutSeconds',
    minimum: number,
  ) => {
    const parsed = parseMinimumInteger(value[key], `ios.pool.${key}`, filePath, minimum);
    if (parsed !== undefined) pool[key] = parsed;
  };
  integer('minBooted', 0);
  integer('maxBooted', 1);
  integer('maxDevices', 1);
  integer('idleShutdownMinutes', 1);
  integer('waitTimeoutSeconds', 0);
  const deviceType = optionalString(value.deviceType, 'ios.pool.deviceType', filePath);
  if (deviceType !== undefined) pool.deviceType = deviceType;
  const runtime = optionalString(value.runtime, 'ios.pool.runtime', filePath);
  if (runtime !== undefined) pool.runtime = runtime;
  if (pool.minBooted !== undefined && pool.maxBooted !== undefined && pool.minBooted > pool.maxBooted)
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires ios.pool.minBooted to be at most ios.pool.maxBooted`,
    );
  if (pool.maxBooted !== undefined && pool.maxDevices !== undefined && pool.maxBooted > pool.maxDevices)
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires ios.pool.maxBooted to be at most ios.pool.maxDevices`,
    );
  if (pool.minBooted !== undefined && pool.maxDevices !== undefined && pool.minBooted > pool.maxDevices)
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires ios.pool.minBooted to be at most ios.pool.maxDevices`,
    );
  return pool;
}
function parseIos(value: unknown, filePath: ConfigSource): IosConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires ios to be an object`);
  assertKeys(value, IOS_KEYS, 'ios', filePath);
  const result: IosConfig = {};
  const pool = parseIosPool(value.pool, filePath);
  if (pool) result.pool = pool;
  const helperPath = optionalString(value.helperPath, 'ios.helperPath', filePath);
  if (helperPath !== undefined) result.helperPath = helperPath;
  if (value.device !== undefined) {
    if (!isObject(value.device))
      throw new Error(`Po config at ${sourcePath(filePath)} requires ios.device to be an object`);
    assertKeys(value.device, IOS_DEVICE_KEYS, 'ios.device', filePath);
    const developmentTeam = optionalString(value.device.developmentTeam, 'ios.device.developmentTeam', filePath);
    if (developmentTeam !== undefined && !/^[A-Z0-9]{10}$/.test(developmentTeam))
      throw new Error(
        `Po config at ${sourcePath(filePath)} requires ios.device.developmentTeam to be 10 uppercase letters or digits`,
      );
    result.device = developmentTeam === undefined ? {} : { developmentTeam };
    if (value.device.availability !== undefined) {
      const availability = value.device.availability;
      if (
        !isObject(availability) ||
        Object.entries(availability).some(
          ([udid, state]) =>
            !/^[a-fA-F0-9]{8}-[a-fA-F0-9]{16}$|^[a-fA-F0-9]{40}$/.test(udid) ||
            (state !== 'available' && state !== 'excluded'),
        )
      )
        throw new Error(
          `Po config at ${sourcePath(filePath)} requires ios.device.availability to map hardware UDIDs to available or excluded`,
        );
      result.device.availability = { ...availability } as Record<string, 'available' | 'excluded'>;
    }
  }
  return result;
}

const KEBAB_ID = '[a-z][a-z0-9]*(?:-[a-z0-9]+)*';
const RUNNER_CAP_ID = new RegExp(`^${KEBAB_ID}$`, 'u');
const RUNNER_COMMAND = /^[a-zA-Z0-9_][a-zA-Z0-9_.+-]{0,127}$/u;
const MAX_RUNNER_CAPS = 32;
const MAX_CAP_COMMANDS = 32;

function parseRunner(value: unknown, filePath: ConfigSource): RunnerConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires runner to be an object`);
  assertKeys(value, ['maxHeavyJobs', 'commandCaps'], 'runner', filePath);
  const maxHeavyJobs = parseMinimumInteger(value.maxHeavyJobs, 'runner.maxHeavyJobs', filePath, 1);
  const runner: RunnerConfig = maxHeavyJobs === undefined ? {} : { maxHeavyJobs };
  const caps = value.commandCaps;
  if (caps === undefined) return runner;
  if (!Array.isArray(caps) || caps.length > MAX_RUNNER_CAPS)
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires runner.commandCaps to be a list of at most ${MAX_RUNNER_CAPS} rules`,
    );
  const ids = new Set(['heavy']);
  runner.commandCaps = caps.map((entry, index) => {
    const location = `runner.commandCaps[${index}]`;
    if (!isObject(entry)) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be an object`);
    assertKeys(entry, ['id', 'limit', 'commands'], location, filePath);
    const { id, commands } = entry;
    if (typeof id !== 'string' || id.length > 32 || !RUNNER_CAP_ID.test(id) || ids.has(id))
      throw new Error(
        `Po config at ${sourcePath(filePath)} requires ${location}.id to be a unique slug other than 'heavy'`,
      );
    ids.add(id);
    const limit = parseMinimumInteger(entry.limit, `${location}.limit`, filePath, 1);
    if (limit === undefined) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location}.limit`);
    if (
      !Array.isArray(commands) ||
      commands.length < 1 ||
      commands.length > MAX_CAP_COMMANDS ||
      !commands.every((command): command is string => typeof command === 'string' && RUNNER_COMMAND.test(command))
    )
      throw new Error(
        `Po config at ${sourcePath(filePath)} requires ${location}.commands to list 1 to ${MAX_CAP_COMMANDS} literal executable basenames`,
      );
    return { id, limit, commands };
  });
  return runner;
}

const TEMPLATE_ID = new RegExp(`^${KEBAB_ID}$`);
/** A background is `none` or the `<pluginId>/<fillId>` of an installed `backdrop` fill. */
const BACKDROP_CHOICE = new RegExp(`^(?:none|${KEBAB_ID}/${KEBAB_ID})$`);

/** `web` and `native` each choose a template, so both read the same `{ template }` shape; `web` also chooses a background. */
function parseTemplateChoice(
  value: unknown,
  root: 'web' | 'native',
  filePath: ConfigSource,
): PoConfig['web'] | PoConfig['native'] {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires ${root} to be an object`);
  assertKeys(value, root === 'web' ? ['template', 'backdrop', 'port', 'headlessPort'] : ['template'], root, filePath);
  const choice: NonNullable<PoConfig['web']> = {};
  if (root === 'web') {
    for (const key of ['port', 'headlessPort'] as const) {
      const port = value[key];
      if (port === undefined) continue;
      if (typeof port !== 'number' || !Number.isInteger(port) || port < 0 || port > 65535)
        throw new Error(`Po config at ${sourcePath(filePath)} requires web.${key} to be an integer from 0 to 65535`);
      choice[key] = port;
    }
  }
  if (value.template !== undefined) {
    const template = optionalString(value.template, `${root}.template`, filePath);
    if (!template || template.length > 160 || !TEMPLATE_ID.test(template)) {
      throw new Error(
        `Po config at ${sourcePath(filePath)} requires ${root}.template to be a kebab-case template identifier`,
      );
    }
    choice.template = template;
  }
  if (value.backdrop !== undefined) {
    const backdrop = optionalString(value.backdrop, `${root}.backdrop`, filePath);
    if (!backdrop || backdrop.length > 160 || !BACKDROP_CHOICE.test(backdrop)) {
      throw new Error(
        `Po config at ${sourcePath(filePath)} requires ${root}.backdrop to be none or <pluginId>/<fillId>`,
      );
    }
    choice.backdrop = backdrop;
  }
  return choice;
}
function parseServer(value: unknown, filePath: ConfigSource): PoConfig['server'] {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires server to be an object`);
  const booleanKeys = ['watchPackages', 'atomicReload', 'targetedReload'] as const;
  assertKeys(value, [...booleanKeys, 'logLevel'], 'server', filePath);
  const server: NonNullable<PoConfig['server']> = {};
  for (const key of booleanKeys) {
    const flag = value[key];
    if (flag === undefined) continue;
    if (typeof flag !== 'boolean')
      throw new Error(`Po config at ${sourcePath(filePath)} requires server.${key} to be a boolean`);
    server[key] = flag;
  }
  if (value.logLevel !== undefined) {
    const parsedLevel = tolerate(filePath, 'server.logLevel', () => {
      if (typeof value.logLevel !== 'string') {
        throw new Error(`Po config at ${sourcePath(filePath)} requires server.logLevel to be a log level string`);
      }
      const parsed = parsePoLogLevel(value.logLevel);
      if (parsed === undefined) {
        throw new Error(
          `Po config at ${sourcePath(filePath)} requires server.logLevel to be one of ${PO_LOG_LEVELS.join(', ')}`,
        );
      }
      return parsed;
    });
    if (parsedLevel !== undefined) server.logLevel = parsedLevel;
  }
  return server;
}
function parseComputerUse(value: unknown, filePath: ConfigSource): ComputerUseConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires computerUse to be an object`);
  assertKeys(value, COMPUTER_USE_KEYS, 'computerUse', filePath);
  const enabled = parseFlexibleBoolean(value.enabled, 'computerUse.enabled', filePath);
  const result: ComputerUseConfig = enabled === undefined ? {} : { enabled };
  const live = value.liveDesktop;
  if (live === undefined) return result;
  if (!isObject(live))
    throw new Error(`Po config at ${sourcePath(filePath)} requires computerUse.liveDesktop to be an object`);
  assertKeys(live, LIVE_DESKTOP_KEYS, 'computerUse.liveDesktop', filePath);
  result.liveDesktop = {
    enabled: parseFlexibleBoolean(live.enabled, 'computerUse.liveDesktop.enabled', filePath) ?? false,
    vision: parseFlexibleBoolean(live.vision, 'computerUse.liveDesktop.vision', filePath) ?? false,
    control: parseFlexibleBoolean(live.control, 'computerUse.liveDesktop.control', filePath) ?? false,
    hybridInput: parseFlexibleBoolean(live.hybridInput, 'computerUse.liveDesktop.hybridInput', filePath) ?? false,
    defaultRetention:
      liveChoice(
        live.defaultRetention,
        ['ephemeral', 'record'],
        'computerUse.liveDesktop.defaultRetention',
        filePath,
      ) ?? 'ephemeral',
    cursorSpeed:
      liveChoice(
        live.cursorSpeed,
        ['slow', 'normal', 'fast', 'instant'],
        'computerUse.liveDesktop.cursorSpeed',
        filePath,
      ) ?? 'normal',
  };
  return result;
}
function parseProfileMemory(value: unknown, filePath: ConfigSource): ProfileMemoryConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires profileMemory to be an object`);
  assertKeys(value, PROFILE_MEMORY_KEYS, 'profileMemory', filePath);
  const automatic = parseFlexibleBoolean(value.automatic, 'profileMemory.automatic', filePath);
  return automatic === undefined ? {} : { automatic };
}
function parseOptionalModelReference(value: unknown, location: string, filePath: ConfigSource): string | undefined {
  const reference = optionalString(value, location, filePath);
  if (reference !== undefined && !MODEL_REFERENCE_PATTERN.test(reference))
    throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} in provider/model-id form`);
  return reference;
}
function parseModels(value: unknown, filePath: ConfigSource): ModelsConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires models to be an object`);
  assertKeys(value, ['default', 'defaultTier', 'thinking', 'pinned', 'tiers'], 'models', filePath);
  const reference = tolerate(filePath, 'models.default', () =>
    parseOptionalModelReference(value.default, 'models.default', filePath),
  );
  const defaultTier = tolerate(filePath, 'models.defaultTier', () => parseDefaultTier(value.defaultTier, filePath));
  const thinking = tolerate(filePath, 'models.thinking', () =>
    parseThinking(value.thinking, 'models.thinking', filePath),
  );
  const pinned = tolerate(filePath, 'models.pinned', () => {
    const list = parseFlexibleList(value.pinned, 'models.pinned', filePath);
    for (const entry of list ?? []) parseOptionalModelReference(entry, 'models.pinned', filePath);
    return list;
  });
  const tiers = tolerate(filePath, 'models.tiers', () => parseModelTiers(value.tiers, filePath));
  return {
    ...(reference === undefined ? {} : { default: reference }),
    ...(defaultTier === undefined ? {} : { defaultTier }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(pinned === undefined ? {} : { pinned }),
    ...(tiers === undefined ? {} : { tiers }),
  };
}
const MODEL_TIER_KEYS = ['fast', 'standard', 'strong'] as const;
/** `models.defaultTier`: a tier name only, since it picks which tier's list a new session starts from. */
function parseDefaultTier(value: unknown, filePath: ConfigSource): (typeof MODEL_TIER_KEYS)[number] | undefined {
  const defaultTier = optionalString(value, 'models.defaultTier', filePath);
  if (defaultTier !== undefined && !(MODEL_TIER_KEYS as readonly string[]).includes(defaultTier))
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires models.defaultTier to be one of ${MODEL_TIER_KEYS.join(', ')}`,
    );
  return defaultTier as (typeof MODEL_TIER_KEYS)[number] | undefined;
}
const MODEL_TIER_MAX_MODELS = 8;
/** `provider/model-id`, optionally suffixed with `:level` for that entry's thinking effort. */
function parseTierModelReference(value: string, location: string, filePath: ConfigSource): void {
  const colon = value.lastIndexOf(':');
  const level = colon > 0 ? value.slice(colon + 1) : undefined;
  const base =
    level !== undefined && THINKING_VALUES.has(level as PlanningThinkingLevel) ? value.slice(0, colon) : value;
  parseOptionalModelReference(base, location, filePath);
}
function parseModelTiers(value: unknown, filePath: ConfigSource): ModelTiersConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires models.tiers to be an object`);
  assertKeys(value, MODEL_TIER_KEYS, 'models.tiers', filePath);
  const tiers: ModelTiersConfig = {};
  for (const tier of MODEL_TIER_KEYS) {
    const entry = value[tier];
    if (entry === undefined) continue;
    const location = `models.tiers.${tier}`;
    if (!isObject(entry)) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be an object`);
    assertKeys(entry, ['models', 'thinking'], location, filePath);
    const models = parseFlexibleList(entry.models, `${location}.models`, filePath) ?? [];
    if (models.length > MODEL_TIER_MAX_MODELS)
      throw new Error(
        `Po config at ${sourcePath(filePath)} allows at most ${MODEL_TIER_MAX_MODELS} models in ${location}.models`,
      );
    for (const model of models) parseTierModelReference(model, `${location}.models`, filePath);
    const thinking = parseThinking(entry.thinking, `${location}.thinking`, filePath);
    tiers[tier] = { models, ...(thinking === undefined ? {} : { thinking }) };
  }
  return tiers;
}
function parseProviders(value: unknown, filePath: ConfigSource): ProvidersConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires providers to be an object`);
  assertKeys(value, ['packages'], 'providers', filePath);
  const packages = parseFlexibleList(value.packages, 'providers.packages', filePath);
  return packages === undefined ? {} : { packages };
}
/** A list, or the comma-separated text the settings page writes for one. */
function parseFlexibleList(value: unknown, location: string, filePath: ConfigSource): string[] | undefined {
  if (value === undefined) return undefined;
  const entries = typeof value === 'string' ? value.split(',') : value;
  if (!Array.isArray(entries) || entries.some((entry) => typeof entry !== 'string'))
    throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be a list of strings`);
  const list = [...new Set((entries as string[]).map((entry) => entry.trim()).filter(Boolean))];
  return list;
}
/** An agent's runtime name: its file's `name`, qualified by its package with a dot. */
const SUBAGENT_NAME = /^[A-Za-z0-9][A-Za-z0-9._-]{0,63}$/u;
function parseSubagentAgents(value: unknown, filePath: ConfigSource): SubagentsConfig['agents'] {
  if (value === undefined) return undefined;
  if (!isObject(value))
    throw new Error(`Po config at ${sourcePath(filePath)} requires subagents.agents to be an object`);
  const agents: NonNullable<SubagentsConfig['agents']> = {};
  for (const [name, entry] of Object.entries(value)) {
    if (!SUBAGENT_NAME.test(name))
      throw new Error(`Po config at ${sourcePath(filePath)} has an invalid agent name in subagents.agents: ${name}`);
    const agent = tolerate(filePath, `subagents.agents.${name}`, () =>
      parseAgent(entry, `subagents.agents.${name}`, filePath),
    );
    if (agent && Object.keys(agent).length > 0) agents[name] = agent;
  }
  return Object.keys(agents).length > 0 ? agents : undefined;
}
export function isReviewModelId(model: unknown): model is string {
  return (
    typeof model === 'string' &&
    model.length <= 256 &&
    /^[a-zA-Z0-9][a-zA-Z0-9._-]*[/][a-zA-Z0-9._:+-]+(?:[/][a-zA-Z0-9._:+-]+)*$/.test(model)
  );
}
export function isReviewModelChoice(model: unknown): model is string {
  return isModelTierName(model) || isReviewModelId(model);
}
function validReviewModels(models: unknown, limit: number): models is string[] {
  return (
    Array.isArray(models) &&
    models.length <= limit &&
    new Set(models).size === models.length &&
    models.every(isReviewModelChoice)
  );
}
function parseReviewFeatures(value: unknown, filePath: ConfigSource): PoReviewConfig['features'] {
  if (value === undefined) return undefined;
  if (!isObject(value))
    throw new Error('Po config at ' + sourcePath(filePath) + ' requires review.features to be an object');
  const features: NonNullable<PoReviewConfig['features']> = {};
  for (const [id, entry] of Object.entries(value)) {
    const feature = tolerate(filePath, 'review.features.' + id, () => parseReviewFeature(id, entry, filePath));
    if (feature !== undefined) features[id] = feature;
  }
  return features;
}
function parseReviewFeature(
  id: string,
  entry: unknown,
  filePath: ConfigSource,
): NonNullable<PoReviewConfig['features']>[string] {
  {
    const location = 'review.features.' + id;
    if (!/^[a-z0-9][a-z0-9-]{0,63}$/.test(id) || id === 'constructor' || id === 'prototype' || !isObject(entry))
      throw new Error('Invalid ' + location + ' at ' + sourcePath(filePath));
    assertKeys(entry, ['enabled', 'models', 'fallbackModels', 'trigger'], location, filePath);
    const { enabled, models, fallbackModels, trigger } = entry;
    if (trigger !== undefined && trigger !== 'artifact' && trigger !== 'on-demand')
      throw new Error(location + '.trigger must be artifact or on-demand at ' + sourcePath(filePath));
    if (enabled !== undefined && typeof enabled !== 'boolean')
      throw new Error(location + '.enabled must be boolean at ' + sourcePath(filePath));
    if (models !== undefined && !validReviewModels(models, id === 'story' ? 1 : 3))
      throw new Error(
        location +
          '.models must list unique tier names or provider/model IDs within the selection limit at ' +
          filePath,
      );
    if (
      fallbackModels !== undefined &&
      (!validReviewModels(fallbackModels, 2) || fallbackModels.some((model) => models?.includes(model)))
    )
      throw new Error(location + '.fallbackModels must list up to two unique alternatives at ' + sourcePath(filePath));
    return {
      ...(trigger === undefined ? {} : { trigger }),
      ...(fallbackModels === undefined ? {} : { fallbackModels }),
      ...(enabled === undefined ? {} : { enabled }),
      ...(models === undefined ? {} : { models }),
    };
  }
}
function parseReview(value: unknown, filePath: ConfigSource): PoReviewConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires review to be an object`);
  assertKeys(value, ['model', 'thinking', 'fallbackModels', 'timeoutMs', 'fallback', 'features'], 'review', filePath);
  const features = tolerate(filePath, 'review.features', () => parseReviewFeatures(value.features, filePath));
  const model = tolerate(filePath, 'review.model', () => optionalString(value.model, 'review.model', filePath));
  const thinking = tolerate(filePath, 'review.thinking', () =>
    parseThinking(value.thinking, 'review.thinking', filePath),
  );
  const fallbackModels = tolerate(filePath, 'review.fallbackModels', () =>
    parseFlexibleList(value.fallbackModels, 'review.fallbackModels', filePath),
  );
  const timeoutMs = tolerate(filePath, 'review.timeoutMs', () =>
    parseMinimumInteger(value.timeoutMs, 'review.timeoutMs', filePath, 1),
  );
  const fallback = tolerate(filePath, 'review.fallback', () => {
    if (value.fallback !== undefined && value.fallback !== 'configured' && value.fallback !== 'any')
      throw new Error(`Po config at ${sourcePath(filePath)} requires review.fallback to be configured or any`);
    return value.fallback as 'configured' | 'any' | undefined;
  });
  return {
    ...(features === undefined ? {} : { features }),
    ...(model === undefined ? {} : { model }),
    ...(thinking === undefined ? {} : { thinking }),
    ...(fallbackModels === undefined ? {} : { fallbackModels }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
    ...(fallback === undefined ? {} : { fallback }),
  };
}
function parseSubagents(value: unknown, filePath: ConfigSource): SubagentsConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires subagents to be an object`);
  assertKeys(value, SUBAGENTS_KEYS, 'subagents', filePath);
  const model = tolerate(filePath, 'subagents.model', () => optionalString(value.model, 'subagents.model', filePath));
  const thinking = tolerate(filePath, 'subagents.thinking', () =>
    parseThinking(value.thinking, 'subagents.thinking', filePath),
  );
  const fallbackModels = tolerate(filePath, 'subagents.fallbackModels', () =>
    parseFlexibleList(value.fallbackModels, 'subagents.fallbackModels', filePath),
  );
  const excludeTools = tolerate(filePath, 'subagents.excludeTools', () =>
    parseFlexibleList(value.excludeTools, 'subagents.excludeTools', filePath),
  );
  const agents = tolerate(filePath, 'subagents.agents', () => parseSubagentAgents(value.agents, filePath));
  return {
    ...(model ? { model } : {}),
    ...(thinking ? { thinking } : {}),
    ...(fallbackModels ? { fallbackModels } : {}),
    ...(excludeTools ? { excludeTools } : {}),
    ...(agents ? { agents } : {}),
  };
}
function parseDesktopEnvironment(value: unknown, filePath: ConfigSource): DesktopEnvironmentConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value))
    throw new Error(`Po config at ${sourcePath(filePath)} requires desktopEnvironment to be an object`);
  assertKeys(value, DESKTOP_ENVIRONMENT_KEYS, 'desktopEnvironment', filePath);
  if (value.inherit !== undefined && value.inherit !== 'all' && value.inherit !== 'core')
    throw new Error(`Po config at ${sourcePath(filePath)} desktopEnvironment.inherit must be all or core`);
  const exclude = parseFlexibleList(value.exclude, 'desktopEnvironment.exclude', filePath);
  const includeOnly = parseFlexibleList(value.includeOnly, 'desktopEnvironment.includeOnly', filePath);
  if (
    value.set !== undefined &&
    (!isObject(value.set) ||
      Object.entries(value.set).some(
        ([name, entry]) => !ENVIRONMENT_VARIABLE_NAME.test(name) || typeof entry !== 'string',
      ))
  )
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires desktopEnvironment.set to map variable names to strings`,
    );
  return {
    ...(value.inherit === undefined ? {} : { inherit: value.inherit }),
    ...(exclude ? { exclude } : {}),
    ...(includeOnly ? { includeOnly } : {}),
    ...(value.set === undefined ? {} : { set: { ...(value.set as Record<string, string>) } }),
  };
}
/**
 * Reads one Po config file.
 *
 * The two-argument form is the contract every harness-launch consumer relies on:
 * an unknown nested key is a hard error, and an unknown root key (usually a
 * section from another Po version) is warned about and ignored. `po sync` opts
 * into the lenient form, which collects every unknown key, every rejected value
 * and its section path as a diagnostic, leaving only the offending field out so
 * its valid siblings still load; `po doctor` reports those diagnostics.
 * Invalid values for known keys throw in the strict form.
 */
export function parsePoConfig(content: string, filePath: string): PoConfig;
export function parsePoConfig(content: string, filePath: string, options: LenientParseOptions): LenientParseResult;
export function parsePoConfig(
  content: string,
  filePath: string,
  options?: LenientParseOptions,
): PoConfig | LenientParseResult {
  if (options?.lenient !== true) return parseStrict(content, filePath);
  const context = new ParseContext(filePath, true);
  return { config: parseStrict(content, context), diagnostics: context.diagnostics };
}

function parseWorkspaces(value: unknown, filePath: ConfigSource): WorkspaceDeclaration[] | undefined {
  if (value === undefined) return undefined;
  if (!Array.isArray(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires workspaces to be a list`);
  const names = new Set<string>();
  return value.map((entry: unknown, index) => {
    const location = `workspaces[${index}]`;
    if (!isObject(entry)) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be an object`);
    assertKeys(entry, WORKSPACE_KEYS, location, filePath);
    const name = optionalString(entry.name, `${location}.name`, filePath);
    if (!name)
      throw new Error(`Po config at ${sourcePath(filePath)} requires ${location}.name to be a non-empty string`);
    if (entry.instructions !== undefined && typeof entry.instructions !== 'string')
      throw new Error(`Po config at ${sourcePath(filePath)} requires ${location}.instructions to be a string`);
    const key = name.toLowerCase();
    if (names.has(key)) throw new Error(`Po config at ${sourcePath(filePath)} has duplicate ${location}.name: ${name}`);
    names.add(key);
    return { name, ...(entry.instructions === undefined ? {} : { instructions: entry.instructions }) };
  });
}

function isRelativeFolder(value: string): boolean {
  return (
    !value.includes('\\') &&
    !value.startsWith('/') &&
    !value.split('/').some((part) => part === '' || part === '.' || part === '..')
  );
}

function parseArtifacts(value: unknown, filePath: ConfigSource): ArtifactsConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires artifacts to be an object`);
  assertKeys(value, ARTIFACTS_KEYS, 'artifacts', filePath);
  const parent = optionalString(value.parent, 'artifacts.parent', filePath);
  if (parent !== undefined && !isRelativeFolder(parent))
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires artifacts.parent to be a relative folder without . or .. segments`,
    );
  return parent === undefined ? {} : { parent };
}

function parseCanvas(value: unknown, filePath: ConfigSource): CanvasConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires canvas to be an object`);
  assertKeys(value, CANVAS_KEYS, 'canvas', filePath);
  const directory = optionalString(value.directory, 'canvas.directory', filePath);
  if (directory === undefined) return {};
  const folder = directory.startsWith(CANVAS_ARTIFACT_PREFIX)
    ? directory.slice(CANVAS_ARTIFACT_PREFIX.length)
    : directory;
  if (!isRelativeFolder(folder.replace(/\/$/u, '')))
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires canvas.directory to be a relative folder or artifact:<folder>, without . or .. segments`,
    );
  return { directory };
}

function parseWorkflows(value: unknown, filePath: ConfigSource): WorkflowsConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires workflows to be an object`);
  assertKeys(value, WORKFLOWS_KEYS, 'workflows', filePath);
  if (value.recovery === undefined) return {};
  if (!isObject(value.recovery))
    throw new Error(`Po config at ${sourcePath(filePath)} requires workflows.recovery to be an object`);
  assertKeys(value.recovery, WORKFLOWS_RECOVERY_KEYS, 'workflows.recovery', filePath);
  const checkEdits = parseFlexibleBoolean(value.recovery.checkEdits, 'workflows.recovery.checkEdits', filePath);
  return { recovery: checkEdits === undefined ? {} : { checkEdits } };
}

function parseWorkspaceCache(value: unknown, filePath: ConfigSource): WorkspaceCacheConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value))
    throw new Error(`Po config at ${sourcePath(filePath)} requires cache.workspace to be an object`);
  assertKeys(value, CACHE_WORKSPACE_KEYS, 'cache.workspace', filePath);
  const maxBytes = parseMinimumInteger(value.maxBytes, 'cache.workspace.maxBytes', filePath, 0);
  const maxObjectBytes = parseMinimumInteger(
    value.maxObjectBytes,
    'cache.workspace.maxObjectBytes',
    filePath,
    MIN_CACHE_OBJECT_BYTES,
  );
  const idleTtlDays = parseBoundedInteger(
    value.idleTtlDays,
    'cache.workspace.idleTtlDays',
    filePath,
    MIN_CACHE_IDLE_TTL_DAYS,
    MAX_CACHE_IDLE_TTL_DAYS,
  );
  if (maxBytes !== undefined && maxBytes > 0 && maxObjectBytes !== undefined && maxObjectBytes > maxBytes)
    throw new Error(
      `Po config at ${sourcePath(filePath)} requires cache.workspace.maxObjectBytes to be at most cache.workspace.maxBytes when maxBytes > 0`,
    );
  return {
    ...(maxBytes === undefined ? {} : { maxBytes }),
    ...(maxObjectBytes === undefined ? {} : { maxObjectBytes }),
    ...(idleTtlDays === undefined ? {} : { idleTtlDays }),
  };
}

function parseCache(value: unknown, filePath: ConfigSource): CacheConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires cache to be an object`);
  assertKeys(value, CACHE_KEYS, 'cache', filePath);
  const workspace = parseWorkspaceCache(value.workspace, filePath);
  return workspace === undefined ? {} : { workspace };
}

function tightenLimit(hostValue: number | undefined, repositoryValue: number | undefined): number | undefined {
  if (hostValue === undefined) return repositoryValue;
  if (repositoryValue === undefined) return hostValue;
  return Math.min(hostValue, repositoryValue);
}

function mergeCache(globalCache?: CacheConfig, repositoryCache?: CacheConfig): CacheConfig | undefined {
  if (!globalCache && !repositoryCache) return undefined;
  const globalWorkspace = globalCache?.workspace;
  const repositoryWorkspace = repositoryCache?.workspace;
  if (!globalWorkspace && !repositoryWorkspace) return {};
  const maxBytes = tightenLimit(globalWorkspace?.maxBytes, repositoryWorkspace?.maxBytes);
  let maxObjectBytes = tightenLimit(globalWorkspace?.maxObjectBytes, repositoryWorkspace?.maxObjectBytes);
  if (maxBytes !== undefined && maxBytes > 0 && maxObjectBytes !== undefined && maxObjectBytes > maxBytes)
    maxObjectBytes = maxBytes;
  const idleTtlDays = tightenLimit(globalWorkspace?.idleTtlDays, repositoryWorkspace?.idleTtlDays);
  return {
    workspace: {
      ...(maxBytes === undefined ? {} : { maxBytes }),
      ...(maxObjectBytes === undefined ? {} : { maxObjectBytes }),
      ...(idleTtlDays === undefined ? {} : { idleTtlDays }),
    },
  };
}
function parseNotificationsAlerts(value: unknown, filePath: ConfigSource): NotificationsAlertsConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value))
    throw new Error(`Po config at ${sourcePath(filePath)} requires notifications.alerts to be an object`);
  assertKeys(value, NOTIFICATIONS_ALERTS_KEYS, 'notifications.alerts', filePath);
  const approvals = parseFlexibleBoolean(value.approvals, 'notifications.alerts.approvals', filePath);
  const input = parseFlexibleBoolean(value.input, 'notifications.alerts.input', filePath);
  const finished = parseFlexibleBoolean(value.finished, 'notifications.alerts.finished', filePath);
  return {
    ...(approvals === undefined ? {} : { approvals }),
    ...(input === undefined ? {} : { input }),
    ...(finished === undefined ? {} : { finished }),
  };
}

const PROMPT_OVERRIDE_KEYS = ['mode', 'template', 'baseVersion'] as const;
const PROMPT_OVERRIDE_ID = /^[a-z][a-z0-9-]*(?:\.[a-z][a-z0-9-]*)+$/u;
const MAX_PROMPT_OVERRIDES = 32;
const MAX_PROMPT_TEMPLATE_BYTES = 65_536;

/**
 * Background model prompt overrides. Host and repository both parse them, but `mergePoConfigs` leaves them out:
 * the prompt service reads each raw layer, so the host (the person's own) override wins over the workspace one
 * whole, and a repository override reaches only that workspace's sessions.
 */
function parsePrompts(value: unknown, filePath: ConfigSource): Record<string, PromptOverrideConfig> | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires prompts to be an object`);
  const ids = Object.keys(value);
  if (ids.length > MAX_PROMPT_OVERRIDES)
    throw new Error(`Po config at ${sourcePath(filePath)} allows at most ${MAX_PROMPT_OVERRIDES} prompts entries`);
  const result: Record<string, PromptOverrideConfig> = {};
  for (const id of ids) {
    if (!PROMPT_OVERRIDE_ID.test(id) || id.length > 80)
      throw new Error(
        `Po config at ${sourcePath(filePath)} has an invalid prompts id: use dotted lowercase ids such as wake.steering`,
      );
    const entry = value[id];
    const location = `prompts.${id}`;
    if (!isObject(entry)) throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be an object`);
    assertKeys(entry, PROMPT_OVERRIDE_KEYS, location, filePath);
    if (entry.mode !== 'append' && entry.mode !== 'replace')
      throw new Error(`Po config at ${sourcePath(filePath)} requires ${location}.mode to be append or replace`);
    const raw = entry.template;
    const template = Array.isArray(raw) && raw.every((line) => typeof line === 'string') ? raw.join('\n') : raw;
    if (typeof template !== 'string' || template.trim().length === 0)
      throw new Error(
        `Po config at ${sourcePath(filePath)} requires ${location}.template to be non-empty text or a list of lines`,
      );
    if (new TextEncoder().encode(template).length > MAX_PROMPT_TEMPLATE_BYTES)
      throw new Error(`Po config at ${sourcePath(filePath)} requires ${location}.template to be at most 64 KiB`);
    const baseVersion = entry.baseVersion;
    if (
      baseVersion !== undefined &&
      (typeof baseVersion !== 'number' || !Number.isSafeInteger(baseVersion) || baseVersion < 1)
    )
      throw new Error(`Po config at ${sourcePath(filePath)} requires ${location}.baseVersion to be a positive integer`);
    result[id] = { mode: entry.mode, template, ...(baseVersion === undefined ? {} : { baseVersion }) };
  }
  return ids.length ? result : undefined;
}

function parseNotifications(value: unknown, filePath: ConfigSource): NotificationsConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires notifications to be an object`);
  assertKeys(value, NOTIFICATIONS_KEYS, 'notifications', filePath);
  const idleCheck = tolerate(filePath, 'notifications.idleCheck', () =>
    parseFlexibleBoolean(value.idleCheck, 'notifications.idleCheck', filePath),
  );
  const idleCheckModel = tolerate(filePath, 'notifications.idleCheckModel', () => {
    const model = optionalString(value.idleCheckModel, 'notifications.idleCheckModel', filePath);
    if (model !== undefined && !isModelTierName(model) && !MODEL_REFERENCE_PATTERN.test(model))
      throw new Error(
        `Po config at ${sourcePath(filePath)} requires notifications.idleCheckModel to be a tier (${MODEL_CHOICE_TIERS.join(', ')}) or in provider/model-id form`,
      );
    return model;
  });
  const idleCheckThinking = tolerate(filePath, 'notifications.idleCheckThinking', () =>
    parseThinking(value.idleCheckThinking, 'notifications.idleCheckThinking', filePath),
  );
  // The settings page writes digits as text, like assistantIdleMinutes.
  const rawDelay = value.idleCheckDelaySeconds;
  const idleCheckDelaySeconds = tolerate(filePath, 'notifications.idleCheckDelaySeconds', () =>
    parseBoundedInteger(
      typeof rawDelay === 'string' && /^\d+$/u.test(rawDelay.trim()) ? Number(rawDelay) : rawDelay,
      'notifications.idleCheckDelaySeconds',
      filePath,
      0,
      86_400,
    ),
  );
  const idleCard = tolerate(filePath, 'notifications.idleCard', () =>
    parseFlexibleBoolean(value.idleCard, 'notifications.idleCard', filePath),
  );
  const alerts = tolerate(filePath, 'notifications.alerts', () => parseNotificationsAlerts(value.alerts, filePath));
  return {
    ...(idleCheck === undefined ? {} : { idleCheck }),
    ...(idleCheckModel === undefined ? {} : { idleCheckModel }),
    ...(idleCheckThinking === undefined ? {} : { idleCheckThinking }),
    ...(idleCheckDelaySeconds === undefined ? {} : { idleCheckDelaySeconds }),
    ...(idleCard === undefined ? {} : { idleCard }),
    ...(alerts === undefined ? {} : { alerts }),
  };
}

function parseStrict(content: string, filePath: ConfigSource): PoConfig {
  const lenient = lenientContext(filePath);
  let parsed: unknown;
  try {
    parsed = parseYaml(content) ?? {};
  } catch (error) {
    if (lenient === undefined)
      throw new Error(`Could not parse Po config at ${sourcePath(filePath)}`, { cause: error });
    lenient.diagnostics.push({
      filePath: lenient.filePath,
      path: '<root>',
      message: `Could not parse Po config: ${error instanceof Error ? error.message : String(error)}`,
      kind: 'invalid-value',
    });
    return { projectTrust: DEFAULT_PROJECT_TRUST };
  }
  if (!isObject(parsed)) {
    if (lenient === undefined) throw new Error(`Po config at ${sourcePath(filePath)} must be a YAML object`);
    lenient.diagnostics.push({
      filePath: lenient.filePath,
      path: '<root>',
      message: 'Po config must be a YAML object',
      kind: 'invalid-value',
    });
    return { projectTrust: DEFAULT_PROJECT_TRUST };
  }
  assertKeys(parsed, ROOT_KEYS, 'root', filePath);
  const field = <T>(key: string, parse: (value: unknown) => T): T | undefined =>
    tolerate(filePath, key, () => parse(parsed[key]));
  const modes = field('modes', (value) => parseModes(value, filePath));
  const trust =
    field('projectTrust', (value) => {
      const candidate = value === undefined ? DEFAULT_PROJECT_TRUST : value;
      if (typeof candidate !== 'string' || !TRUST_VALUES.has(candidate as ProjectTrust))
        throw new Error(`Po config at ${sourcePath(filePath)} projectTrust must be ask, always, or never`);
      return candidate as ProjectTrust;
    }) ?? DEFAULT_PROJECT_TRUST;
  const marketplace = field('marketplace', (value) =>
    value === undefined ? undefined : parseMarketplaceConfig(value, filePath),
  );
  const database = field('database', (value) =>
    value === undefined ? undefined : parseDatabaseConfig(value, sourcePath(filePath)),
  );
  const wake = field('wake', (value) => parseWake(value, filePath));
  return {
    modes,
    ...(marketplace === undefined ? {} : { marketplace }),
    ...(database === undefined ? {} : { database }),
    server: field('server', (value) => parseServer(value, filePath)),
    computerUse: field('computerUse', (value) => parseComputerUse(value, filePath)),
    desktopEnvironment: field('desktopEnvironment', (value) => parseDesktopEnvironment(value, filePath)),
    profileMemory: field('profileMemory', (value) => parseProfileMemory(value, filePath)),
    models: field('models', (value) => parseModels(value, filePath)),
    providers: field('providers', (value) => parseProviders(value, filePath)),
    review: field('review', (value) => parseReview(value, filePath)),
    subagents: field('subagents', (value) => parseSubagents(value, filePath)),
    projectTrust: trust,
    workspaces: field('workspaces', (value) => parseWorkspaces(value, filePath)),
    artifacts: field('artifacts', (value) => parseArtifacts(value, filePath)),
    canvas: field('canvas', (value) => parseCanvas(value, filePath)),
    workflows: field('workflows', (value) => parseWorkflows(value, filePath)),
    notifications: field('notifications', (value) => parseNotifications(value, filePath)),
    cache: field('cache', (value) => parseCache(value, filePath)),
    editor: field('editor', (value) => parseEditor(value, filePath)),
    browse: field('browse', (value) => parseBrowse(value, filePath)),
    ios: field('ios', (value) => parseIos(value, filePath)),
    runner: field('runner', (value) => parseRunner(value, filePath)),
    voice: field('voice', (value) => parseVoice(value, filePath)),
    selection: field('selection', (value) => parseSelection(value, filePath)),
    web: field('web', (value) => parseTemplateChoice(value, 'web', filePath)),
    native: field('native', (value) => parseTemplateChoice(value, 'native', filePath)),
    prompts: field('prompts', (value) => parsePrompts(value, filePath)),
    ...(wake === undefined ? {} : { wake }),
  };
}
function parseModes(value: unknown, filePath: ConfigSource): PoConfig['modes'] {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires modes to be an object`);
  assertKeys(value, MODE_KEYS, 'modes', filePath);
  const planning = tolerate(filePath, 'modes.planning', () =>
    value.planning === undefined ? undefined : parsePlanningModeConfig(value.planning, filePath),
  );
  const autocompact = tolerate(filePath, 'modes.autocompact', () =>
    value.autocompact === undefined ? undefined : parseAutocompactModeConfig(value.autocompact, filePath),
  );
  return {
    ...(planning === undefined ? {} : { planning }),
    ...(autocompact === undefined ? {} : { autocompact }),
  };
}
const WAKE_KEYS = ['planner', 'evaluator'] as const;
const WAKE_PLANNER_KEYS = ['model', 'thinkingLevel'] as const;
const WAKE_EVALUATOR_KEYS = [
  'models',
  'model',
  'enabled',
  'steeringPacketEnabled',
  'thinkingLevel',
  'maxTurns',
  'timeoutMs',
] as const;
/** Wake's evaluator bounds, mirrored from po-wake so a config file cannot carry a value Wake would refuse. */
const WAKE_EVALUATOR_MAX_TURNS = { minimum: 1, maximum: 32 } as const;
const WAKE_EVALUATOR_TIMEOUT_MS = { minimum: 1_000, maximum: 600_000 } as const;
/** A Wake model: a tier name or `provider/model-id`, optionally suffixed with `:level`. */
function parseWakeModel(value: unknown, location: string, filePath: ConfigSource): string | undefined {
  const model = optionalString(value, location, filePath);
  if (model === undefined || isModelTierName(model)) return model;
  if (model.length > 256)
    throw new Error(`Po config at ${sourcePath(filePath)} requires ${location} to be at most 256 characters`);
  parseTierModelReference(model, location, filePath);
  return model;
}
function parseWake(value: unknown, filePath: ConfigSource): WakeConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires wake to be an object`);
  assertKeys(value, WAKE_KEYS, 'wake', filePath);
  const planner = tolerate(filePath, 'wake.planner', () => parseWakePlanner(value.planner, filePath));
  const evaluator = tolerate(filePath, 'wake.evaluator', () => parseWakeEvaluator(value.evaluator, filePath));
  return {
    ...(planner === undefined ? {} : { planner }),
    ...(evaluator === undefined ? {} : { evaluator }),
  };
}
function parseWakePlanner(value: unknown, filePath: ConfigSource): WakePlannerConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires wake.planner to be an object`);
  assertKeys(value, WAKE_PLANNER_KEYS, 'wake.planner', filePath);
  const model = tolerate(filePath, 'wake.planner.model', () =>
    parseWakeModel(value.model, 'wake.planner.model', filePath),
  );
  const thinkingLevel = tolerate(filePath, 'wake.planner.thinkingLevel', () =>
    parseThinking(value.thinkingLevel, 'wake.planner.thinkingLevel', filePath),
  );
  return {
    ...(model === undefined ? {} : { model }),
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
  };
}
function parseWakeEvaluator(value: unknown, filePath: ConfigSource): WakeEvaluatorConfig | undefined {
  if (value === undefined) return undefined;
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires wake.evaluator to be an object`);
  assertKeys(value, WAKE_EVALUATOR_KEYS, 'wake.evaluator', filePath);
  const location = 'wake.evaluator';
  const models = tolerate(filePath, `${location}.models`, () => {
    if (value.models === undefined) return undefined;
    if (!Array.isArray(value.models) || value.models.length === 0)
      throw new Error(`Po config at ${sourcePath(filePath)} requires ${location}.models to be a non-empty list`);
    const list = value.models.map((entry) => parseWakeModel(entry, `${location}.models`, filePath)!);
    if (new Set(list).size !== list.length)
      throw new Error(`Po config at ${sourcePath(filePath)} requires ${location}.models to be unique`);
    return list;
  });
  const model = tolerate(filePath, `${location}.model`, () =>
    parseWakeModel(value.model, `${location}.model`, filePath),
  );
  const enabled = tolerate(filePath, `${location}.enabled`, () => {
    if (value.enabled !== undefined && typeof value.enabled !== 'boolean')
      throw new Error(`Po config at ${sourcePath(filePath)} requires ${location}.enabled to be true or false`);
    return value.enabled as boolean | undefined;
  });
  const steeringPacketEnabled = tolerate(filePath, `${location}.steeringPacketEnabled`, () => {
    if (value.steeringPacketEnabled !== undefined && typeof value.steeringPacketEnabled !== 'boolean')
      throw new Error(
        `Po config at ${sourcePath(filePath)} requires ${location}.steeringPacketEnabled to be true or false`,
      );
    return value.steeringPacketEnabled as boolean | undefined;
  });
  const thinkingLevel = tolerate(filePath, `${location}.thinkingLevel`, () =>
    parseThinking(value.thinkingLevel, `${location}.thinkingLevel`, filePath),
  );
  const maxTurns = tolerate(filePath, `${location}.maxTurns`, () =>
    parseBoundedInteger(
      value.maxTurns,
      `${location}.maxTurns`,
      filePath,
      WAKE_EVALUATOR_MAX_TURNS.minimum,
      WAKE_EVALUATOR_MAX_TURNS.maximum,
    ),
  );
  const timeoutMs = tolerate(filePath, `${location}.timeoutMs`, () =>
    parseBoundedInteger(
      value.timeoutMs,
      `${location}.timeoutMs`,
      filePath,
      WAKE_EVALUATOR_TIMEOUT_MS.minimum,
      WAKE_EVALUATOR_TIMEOUT_MS.maximum,
    ),
  );
  return {
    ...(models === undefined ? {} : { models }),
    ...(model === undefined ? {} : { model }),
    ...(enabled === undefined ? {} : { enabled }),
    ...(steeringPacketEnabled === undefined ? {} : { steeringPacketEnabled }),
    ...(thinkingLevel === undefined ? {} : { thinkingLevel }),
    ...(maxTurns === undefined ? {} : { maxTurns }),
    ...(timeoutMs === undefined ? {} : { timeoutMs }),
  };
}
function parseMarketplaceConfig(value: unknown, filePath: ConfigSource): NonNullable<PoConfig['marketplace']> {
  if (!isObject(value)) throw new Error(`Po config at ${sourcePath(filePath)} requires marketplace to be an object`);
  assertKeys(value, ['url'], 'marketplace', filePath);
  const url = optionalString(value.url, 'marketplace.url', filePath);
  if (!url) throw new Error(`Po config at ${sourcePath(filePath)} requires marketplace.url`);
  return { url: marketplaceOrigin(url) };
}

function mergeAgent(
  globalValue?: PlanningAgentConfig,
  repositoryValue?: PlanningAgentConfig,
): PlanningAgentConfig | undefined {
  return globalValue || repositoryValue ? { ...globalValue, ...repositoryValue } : undefined;
}
function mergeSubagents(globalValue?: SubagentsConfig, repositoryValue?: SubagentsConfig): SubagentsConfig | undefined {
  if (!globalValue && !repositoryValue) return undefined;
  const names = new Set([...Object.keys(globalValue?.agents ?? {}), ...Object.keys(repositoryValue?.agents ?? {})]);
  const agents = Object.fromEntries(
    [...names].map((name) => [name, mergeAgent(globalValue?.agents?.[name], repositoryValue?.agents?.[name])!]),
  );
  return { ...globalValue, ...repositoryValue, ...(names.size > 0 ? { agents } : {}) };
}
/**
 * A workspace may set its own model choices. Each key replaces the host's, and each tier replaces the host's
 * tier of the same name, so a workspace can pin one tier and keep the host's others.
 */
function mergeModels(globalValue?: ModelsConfig, repositoryValue?: ModelsConfig): ModelsConfig | undefined {
  if (!globalValue && !repositoryValue) return undefined;
  const tiers =
    globalValue?.tiers || repositoryValue?.tiers ? { ...globalValue?.tiers, ...repositoryValue?.tiers } : undefined;
  return { ...globalValue, ...repositoryValue, ...(tiers ? { tiers } : {}) };
}
/** Repository declarations `mergePoConfigs` refuses because only the host may set them. */
const HOST_ONLY_MERGE_PATHS: readonly (readonly string[])[] = [
  ['server'],
  ['web', 'port'],
  ['web', 'headlessPort'],
  ['database'],
  ['marketplace'],
  ['voice', 'mode'],
  ['voice', 'autoCapture'],
  ['voice', 'live'],
  ['computerUse'],
  ['desktopEnvironment'],
  ['browse'],
  ['ios'],
  ['runner'],
  ['profileMemory'],
  ['providers'],
  ['wake'],
];

function withoutKeyPath(value: Record<string, unknown>, keyPath: readonly string[]): Record<string, unknown> {
  const [head, ...rest] = keyPath;
  if (head === undefined || !(head in value)) return value;
  const { [head]: child, ...others } = value;
  if (rest.length === 0) return others;
  return isPlainRecord(child) ? { ...others, [head]: withoutKeyPath(child, rest) } : value;
}

/**
 * The repository config with every host-only declaration removed, each reported as a `scope` diagnostic against
 * `repositoryFilePath`. What `mergePoConfigsLenient` merges, and what `po sync` warns about.
 */
export function withoutHostOnlyDeclarations(
  repositoryConfig: PoConfig,
  diagnostics: ConfigDiagnostic[],
  repositoryFilePath: string,
): PoConfig {
  let config = repositoryConfig as unknown as Record<string, unknown>;
  for (const keyPath of HOST_ONLY_MERGE_PATHS) {
    const value = valueAtKeyPath(config, keyPath);
    if (value === undefined || value === null || value === false) continue;
    config = withoutKeyPath(config, keyPath);
    diagnostics.push({
      filePath: repositoryFilePath,
      path: keyPath.join('.'),
      message: `${keyPath.join('.')} is host-only; configure it in the host config.yaml`,
      kind: 'scope',
    });
  }
  return config as unknown as PoConfig;
}

/**
 * As `mergePoConfigs`, but a host-only key declared in the repository file is dropped with a `scope` diagnostic
 * instead of throwing. Only `po sync` and diagnostics use it; runtime merges stay strict.
 */
export function mergePoConfigsLenient(
  hostConfig: PoConfig,
  repositoryConfig: PoConfig,
  diagnostics: ConfigDiagnostic[],
  repositoryFilePath: string,
): PoConfig {
  return mergePoConfigs(hostConfig, withoutHostOnlyDeclarations(repositoryConfig, diagnostics, repositoryFilePath));
}

/**
 * Merges the host and repository files into one view. `prompts` is deliberately left out: overrides are read
 * from the raw layers by the prompt service, so the host override wins whole and a repository override reaches
 * only that workspace's sessions. `prompts.read` and `prompts.list` are the source of truth, not this view.
 */
export function mergePoConfigs(globalConfig: PoConfig, repositoryConfig: PoConfig): PoConfig {
  if (repositoryConfig.server)
    throw new PoConfigScopeError({
      message: 'Repository Po config server is host-only; configure it in the host config.yaml',
    });
  for (const key of ['port', 'headlessPort'] as const)
    if (repositoryConfig.web?.[key] !== undefined)
      throw new PoConfigScopeError({
        message: `Repository Po config web.${key} is host-only; configure it in the host config.yaml`,
      });
  if (repositoryConfig.database)
    throw new PoConfigScopeError({
      message: 'Repository Po config database is host-only; configure it in ~/.po/config.yaml',
    });
  if (repositoryConfig.marketplace)
    throw new PoConfigScopeError({
      message: 'Repository Po config marketplace is host-only; configure it in ~/.po/config.yaml',
    });
  if (repositoryConfig.voice?.mode)
    throw new PoConfigScopeError({
      message: 'Repository Po config voice.mode is global-only; configure it in ~/.po/config.yaml',
    });
  if (repositoryConfig.voice?.autoCapture)
    throw new PoConfigScopeError({
      message: 'Repository Po config voice.autoCapture is global-only; configure it in ~/.po/config.yaml',
    });
  if (repositoryConfig.voice?.live)
    throw new PoConfigScopeError({
      message: 'Repository Po config voice.live is global-only; configure it in ~/.po/config.yaml',
    });
  if (repositoryConfig.computerUse)
    throw new PoConfigScopeError({
      message: 'Repository Po config computerUse is global-only; configure it in ~/.po/config.yaml',
    });
  if (repositoryConfig.desktopEnvironment)
    throw new PoConfigScopeError({
      message: 'Repository Po config desktopEnvironment is global-only; configure it in ~/.po/config.yaml',
    });
  if (repositoryConfig.browse)
    throw new PoConfigScopeError({
      message: 'Repository Po config browse is global-only; configure it in ~/.po/config.yaml',
    });
  if (repositoryConfig.ios)
    throw new PoConfigScopeError({
      message: 'Repository Po config ios is global-only; configure it in ~/.po/config.yaml',
    });
  if (repositoryConfig.runner)
    throw new PoConfigScopeError({
      message: 'Repository Po config runner is host-only; configure it in ~/.po/config.yaml',
    });
  if (repositoryConfig.profileMemory)
    throw new PoConfigScopeError({
      message: 'Repository Po config profileMemory is global-only; configure it in ~/.po/config.yaml',
    });
  if (repositoryConfig.providers)
    throw new PoConfigScopeError({
      message: 'Repository Po config providers is host-only; configure it in ~/.po/config.yaml',
    });
  if (repositoryConfig.wake)
    throw new PoConfigScopeError({
      message: 'Repository Po config wake is host-only; configure it in ~/.po/config.yaml',
    });
  const globalPlanning = globalConfig.modes?.planning;
  const repositoryPlanning = repositoryConfig.modes?.planning;
  const planning =
    globalPlanning || repositoryPlanning
      ? {
          main: mergeAgent(globalPlanning?.main, repositoryPlanning?.main),
          subagents: mergeAgent(globalPlanning?.subagents, repositoryPlanning?.subagents),
          plansDirectory: repositoryPlanning?.plansDirectory ?? globalPlanning?.plansDirectory,
          // Whole entries by id: a workspace mode replaces the host mode it shares an id with.
          ...(globalPlanning?.modes || repositoryPlanning?.modes
            ? { modes: { ...globalPlanning?.modes, ...repositoryPlanning?.modes } }
            : {}),
        }
      : undefined;
  const globalAutocompact = globalConfig.modes?.autocompact;
  const repositoryAutocompact = repositoryConfig.modes?.autocompact;
  // Per key, so a repository can pin the model and inherit the ladder, or the
  // other way round. `overrides` is deliberately not merged that way: the spread
  // below lets a repository list replace the global one whole, because the rules
  // are first-match-wins and interleaving two files a reader cannot see together
  // would decide precedence somewhere neither of them says.
  const autocompact =
    globalAutocompact || repositoryAutocompact
      ? {
          ...globalAutocompact,
          ...repositoryAutocompact,
          ...(globalAutocompact?.thresholds || repositoryAutocompact?.thresholds
            ? { thresholds: { ...globalAutocompact?.thresholds, ...repositoryAutocompact?.thresholds } }
            : {}),
        }
      : undefined;
  const features = { ...globalConfig.review?.features };
  for (const [id, feature] of Object.entries(repositoryConfig.review?.features ?? {})) {
    features[id] = { ...features[id], ...feature };
  }
  const voice = mergeVoice(globalConfig.voice, repositoryConfig.voice);
  return {
    modes:
      planning || autocompact
        ? { ...(planning ? { planning } : {}), ...(autocompact ? { autocompact } : {}) }
        : undefined,
    ...(globalConfig.marketplace ? { marketplace: globalConfig.marketplace } : {}),
    ...(globalConfig.database ? { database: globalConfig.database } : {}),
    server: globalConfig.server,
    computerUse: globalConfig.computerUse,
    desktopEnvironment: globalConfig.desktopEnvironment,
    profileMemory: globalConfig.profileMemory,
    models: mergeModels(globalConfig.models, repositoryConfig.models),
    providers: globalConfig.providers,
    ...(globalConfig.wake ? { wake: globalConfig.wake } : {}),
    review:
      globalConfig.review || repositoryConfig.review
        ? {
            ...globalConfig.review,
            ...repositoryConfig.review,
            ...(globalConfig.review?.features || repositoryConfig.review?.features ? { features } : {}),
          }
        : undefined,
    // Per key, so a repository can pin the model and keep the global fallbacks; per agent and key below that.
    subagents: mergeSubagents(globalConfig.subagents, repositoryConfig.subagents),
    projectTrust: repositoryConfig.projectTrust,
    workspaces: repositoryConfig.workspaces,
    artifacts: repositoryConfig.artifacts,
    canvas:
      globalConfig.canvas || repositoryConfig.canvas
        ? { directory: repositoryConfig.canvas?.directory ?? globalConfig.canvas?.directory }
        : undefined,
    // A repository false or true wins over the host's; unset inherits it.
    workflows:
      globalConfig.workflows || repositoryConfig.workflows
        ? {
            recovery: {
              checkEdits:
                repositoryConfig.workflows?.recovery?.checkEdits ?? globalConfig.workflows?.recovery?.checkEdits,
            },
          }
        : undefined,
    notifications:
      globalConfig.notifications || repositoryConfig.notifications
        ? {
            idleCheck: repositoryConfig.notifications?.idleCheck ?? globalConfig.notifications?.idleCheck,
            idleCheckModel:
              repositoryConfig.notifications?.idleCheckModel ?? globalConfig.notifications?.idleCheckModel,
            idleCheckThinking:
              repositoryConfig.notifications?.idleCheckThinking ?? globalConfig.notifications?.idleCheckThinking,
            idleCheckDelaySeconds:
              repositoryConfig.notifications?.idleCheckDelaySeconds ??
              globalConfig.notifications?.idleCheckDelaySeconds,
            idleCard: repositoryConfig.notifications?.idleCard ?? globalConfig.notifications?.idleCard,
            ...(globalConfig.notifications?.alerts || repositoryConfig.notifications?.alerts
              ? {
                  alerts: {
                    approvals:
                      repositoryConfig.notifications?.alerts?.approvals ??
                      globalConfig.notifications?.alerts?.approvals,
                    input: repositoryConfig.notifications?.alerts?.input ?? globalConfig.notifications?.alerts?.input,
                    finished:
                      repositoryConfig.notifications?.alerts?.finished ?? globalConfig.notifications?.alerts?.finished,
                  },
                }
              : {}),
          }
        : undefined,
    cache: mergeCache(globalConfig.cache, repositoryConfig.cache),
    editor: globalConfig.editor,
    browse: globalConfig.browse,
    ios: globalConfig.ios,
    runner: globalConfig.runner,
    voice,
    web:
      globalConfig.web || repositoryConfig.web
        ? {
            ...(globalConfig.web?.port === undefined ? {} : { port: globalConfig.web.port }),
            ...(globalConfig.web?.headlessPort === undefined ? {} : { headlessPort: globalConfig.web.headlessPort }),
            // Host-only: a workspace may declare template plugins, but only the host chooses one.
            template: globalConfig.web?.template,
            backdrop: repositoryConfig.web?.backdrop ?? globalConfig.web?.backdrop,
          }
        : undefined,
    native: globalConfig.native ? { template: globalConfig.native.template } : undefined,
    // Per key, so a repository can pin one axis and inherit the rest.
    selection:
      globalConfig.selection || repositoryConfig.selection
        ? { ...globalConfig.selection, ...repositoryConfig.selection }
        : undefined,
  };
}
function mergeAdapter(
  globalValue?: VoiceAdapterConfig,
  repositoryValue?: VoiceAdapterConfig,
): VoiceAdapterConfig | undefined {
  if (!globalValue && !repositoryValue) return undefined;
  return { ...globalValue, ...repositoryValue, model: repositoryValue?.model ?? globalValue!.model };
}
function mergeVoice(globalValue?: VoiceConfig, repositoryValue?: VoiceConfig): VoiceConfig | undefined {
  if (!globalValue && !repositoryValue) return undefined;
  return {
    ...globalValue,
    ...repositoryValue,
    ...(globalValue?.mode ? { mode: globalValue.mode } : {}),
    recorder:
      globalValue?.recorder || repositoryValue?.recorder
        ? { ...globalValue?.recorder, ...repositoryValue?.recorder }
        : undefined,
    adapters:
      globalValue?.adapters || repositoryValue?.adapters
        ? {
            [WHISPER_CPP_ENGINE]: mergeAdapter(
              globalValue?.adapters?.[WHISPER_CPP_ENGINE],
              repositoryValue?.adapters?.[WHISPER_CPP_ENGINE],
            ),
            [OPENAI_WHISPER_ENGINE]: mergeAdapter(
              globalValue?.adapters?.[OPENAI_WHISPER_ENGINE],
              repositoryValue?.adapters?.[OPENAI_WHISPER_ENGINE],
            ),
            [MLX_WHISPER_ENGINE]: mergeAdapter(
              globalValue?.adapters?.[MLX_WHISPER_ENGINE],
              repositoryValue?.adapters?.[MLX_WHISPER_ENGINE],
            ),
          }
        : undefined,
    ...(globalValue?.autoCapture ? { autoCapture: globalValue.autoCapture } : {}),
  };
}
/**
 * Resolves voice settings, optionally shadowed by the active profile's override.
 *
 * The override is per field, so a persona that sets only `rate` keeps the voice
 * from config.yaml. `engine` is deliberately not overridable: it selects the
 * synthesiser binary, which is a machine-level fact rather than a persona's.
 *
 * The result is read once when autonomous voice activates, because
 * `VoiceNarrationPlayback.config` is assigned in `activate()` and has no setter.
 * That is sufficient today only because every profile switch reloads the
 * session, which deactivates and reactivates voice. A future in-place profile
 * switch would leave the spoken voice stale until the next activation.
 */
export function resolveVoiceConfig(config: VoiceConfig, ttsOverride?: PersonaVoiceOverride): ResolvedVoiceConfig {
  return {
    mode: config.mode ?? DEFAULT_VOICE_MODE,
    engine: config.engine ?? DEFAULT_VOICE_ENGINE,
    language: config.language ?? DEFAULT_VOICE_LANGUAGE,
    recorder: { ...config.recorder, device: config.recorder?.device ?? DEFAULT_RECORDER_DEVICE },
    adapters: config.adapters ?? {},
    ...(config.autoCapture
      ? {
          autoCapture: {
            ...config.autoCapture,
            startPhrases: [...(config.autoCapture.startPhrases ?? [])],
            stopPhrases: [...(config.autoCapture.stopPhrases ?? [])],
            // Unlike start and stop phrases, these default to a non-empty list: without
            // a send phrase a draft could be opened and never submitted.
            composeOpenPhrases: [...(config.autoCapture.composeOpenPhrases ?? DEFAULT_COMPOSE_OPEN_PHRASES)],
            composeSendPhrases: [...(config.autoCapture.composeSendPhrases ?? DEFAULT_COMPOSE_SEND_PHRASES)],
            composeCancelPhrases: [...(config.autoCapture.composeCancelPhrases ?? DEFAULT_COMPOSE_CANCEL_PHRASES)],
            utteranceIdleMs: config.autoCapture.utteranceIdleMs ?? DEFAULT_UTTERANCE_IDLE_MS,
            composeUtteranceIdleMs: config.autoCapture.composeUtteranceIdleMs ?? DEFAULT_COMPOSE_UTTERANCE_IDLE_MS,
            composeNudgeMs: config.autoCapture.composeNudgeMs ?? DEFAULT_COMPOSE_NUDGE_MS,
            transcriptionTimeoutMs: config.autoCapture.transcriptionTimeoutMs ?? DEFAULT_TRANSCRIPTION_TIMEOUT_MS,
            tts: {
              ...config.autoCapture.tts,
              ...(ttsOverride?.voice === undefined ? {} : { voice: ttsOverride.voice }),
              ...(ttsOverride?.rate === undefined ? {} : { rate: ttsOverride.rate }),
            },
          },
        }
      : {}),
  };
}

/**
 * Which files a key may be written to.
 *
 * `mergePoConfigs` above already decides this per field, but it decides it by
 * doing it: `editor` reads only from the host side, `projectTrust` only from
 * the repository side, and repository `voice.mode`, `voice.autoCapture` or
 * `voice.live` declarations throw outright. A caller holding a key path has no way to ask.
 * surface offers writes that throw, or worse, writes that land in a file the
 * merge will ignore, so the change appears to do nothing.
 *
 * Declared here rather than beside the writer because the rule is a property of
 * the merge, not of the filesystem, and a test asserts the two agree.
 */
export type ConfigKeyScope = 'host' | 'repository' | 'both';

/**
 * Root keys the merge reads from one side only. `prompts` is `both` but never merged: the prompt service
 * reads it from each raw layer, host first.
 */
const GLOBAL_ONLY_ROOTS: readonly string[] = [
  'marketplace',
  'database',
  'server',
  'computerUse',
  'desktopEnvironment',
  'profileMemory',
  'providers',
  'editor',
  'browse',
  'ios',
  'runner',
  'wake',
];
const REPOSITORY_ONLY_ROOTS: readonly string[] = ['projectTrust', 'workspaces', 'artifacts'];
/** Nested exceptions; a repository declaration of any of them throws in the merge. */
const GLOBAL_ONLY_PATHS: readonly (readonly string[])[] = [
  ['web', 'port'],
  ['web', 'headlessPort'],
  ['voice', 'mode'],
  ['voice', 'autoCapture'],
  ['voice', 'live'],
];
/**
 * Host-only paths a repository may still carry from older releases. The merge ignores them instead of throwing,
 * so an existing workspace keeps loading while its stale choice stops overriding the host.
 */
const IGNORED_REPOSITORY_PATHS: readonly (readonly string[])[] = [
  ['web', 'template'],
  ['native', 'template'],
];

function startsWith(keyPath: readonly string[], prefix: readonly string[]): boolean {
  return prefix.length <= keyPath.length && prefix.every((segment, index) => keyPath[index] === segment);
}

/**
 * The scopes a key path accepts. An unknown root answers `both` rather than
 * throwing: the parser is what rejects unsupported keys, and it reports them
 * far better than a scope lookup could.
 */
export function configScopeOf(keyPath: readonly string[]): ConfigKeyScope {
  const layers = configLayersOf(keyPath);
  const host = layers.includes('host');
  const workspace = layers.includes('workspace');
  if (host && !workspace) return 'host';
  if (workspace && !host) return 'repository';
  return 'both';
}

/**
 * Leaf keys a session may override for itself, `*` matching any one segment. Model and reasoning choices only:
 * nothing that names a machine, grants authority, or spends money beyond the session's own turns.
 */
const SESSION_CONFIG_PATHS: readonly (readonly string[])[] = [
  ['models', 'defaultTier'],
  ['modes', 'planning', 'main', 'model'],
  ['modes', 'planning', 'main', 'thinking'],
  ['modes', 'planning', 'subagents', 'model'],
  ['modes', 'planning', 'subagents', 'thinking'],
  ['modes', 'autocompact', 'model'],
  ['subagents', 'model'],
  ['subagents', 'thinking'],
  ['subagents', 'agents', '*', 'model'],
  ['subagents', 'agents', '*', 'thinking'],
  ['notifications', 'idleCheckModel'],
  ['voice', 'language'],
];

/** Whether a session may override this exact leaf key in its journal. */
export function isSessionConfigKey(keyPath: readonly string[]): boolean {
  return SESSION_CONFIG_PATHS.some(
    (pattern) =>
      pattern.length === keyPath.length &&
      pattern.every((segment, index) => segment === '*' || segment === keyPath[index]),
  );
}

/** Every config layer in precedence order, lowest first. */
export const CONFIG_LAYER_NAMES: readonly ConfigLayerName[] = ['global', 'host', 'workspace', 'session'];

/**
 * The layers that may declare a key path, lowest precedence first. Host-only keys answer `['host']`,
 * workspace-only keys `['workspace']`; portable keys add `global` and session-overridable leaves add `session`.
 * `models.defaultTier` is the one `models` key every layer may set, because a tier names no machine-local model.
 * An unknown root answers host and workspace rather than throwing: the parser is what rejects unsupported keys.
 */
export function configLayersOf(keyPath: readonly string[]): readonly ConfigLayerName[] {
  if (keyPath.length === 0) return ['host', 'workspace'];
  if ([...GLOBAL_ONLY_PATHS, ...IGNORED_REPOSITORY_PATHS].some((prefix) => startsWith(keyPath, prefix)))
    return ['host'];
  const root = keyPath[0]!;
  if (GLOBAL_ONLY_ROOTS.includes(root)) return ['host'];
  if (REPOSITORY_ONLY_ROOTS.includes(root)) return ['workspace'];
  // Host and trust-gated workspace only: a member's portable settings or a session must not turn paid review on.
  if (startsWith(keyPath, ['review', 'features'])) return ['host', 'workspace'];
  return CONFIG_LAYER_NAMES.filter(
    (layer) =>
      layer === 'host' ||
      layer === 'workspace' ||
      (layer === 'global' && isPortableConfigKey(keyPath)) ||
      (layer === 'session' && isSessionConfigKey(keyPath)),
  );
}

// One portable-key allowlist, owned by po-core so the identity issuer can enforce it on writes too.
export { isPortableConfigKey, nonPortableConfigKeys } from '@agimon-ai/po-core';
/**
 * Validates a global settings document as text: it throws when the YAML is not a valid Po config, and
 * returns the leaf keys that may not be global (empty when the document is acceptable).
 */
export function nonPortableConfigText(content: string, filePath: string = 'global settings'): string[] {
  let document: unknown;
  try {
    document = parseYaml(content) ?? {};
  } catch (error) {
    throw new Error(`Could not parse Po config at ${sourcePath(filePath)}`, { cause: error });
  }
  // JSON is YAML, so the config parser checks everything except the member's profile.
  parsePoConfig(JSON.stringify(isPlainRecord(document) ? withoutPerson(document) : document), filePath);
  return nonPortableConfigKeys(document);
}

/** The member's profile rides in the global document but is not host config. */
function withoutPerson(document: Record<string, unknown>): Record<string, unknown> {
  const { person: _person, ...config } = document;
  return config;
}

function portableSubset(value: Record<string, unknown>, prefix: readonly string[]): Record<string, unknown> {
  const result: Record<string, unknown> = {};
  for (const [key, child] of Object.entries(value)) {
    const keyPath = [...prefix, key];
    if (isPlainRecord(child) && Object.keys(child).length > 0) {
      const nested = portableSubset(child, keyPath);
      if (Object.keys(nested).length > 0) result[key] = nested;
    } else if (isPortableConfigKey(keyPath)) result[key] = child;
  }
  return result;
}

function mergeRecords(base: Record<string, unknown>, override: Record<string, unknown>): Record<string, unknown> {
  const result: Record<string, unknown> = { ...base };
  for (const [key, value] of Object.entries(override)) {
    const current = result[key];
    result[key] = isPlainRecord(current) && isPlainRecord(value) ? mergeRecords(current, value) : value;
  }
  return result;
}

/**
 * The host document with the global tier beneath it: only portable global keys come through and the
 * host wins every conflict. Both inputs are raw parsed YAML; parse the result like a host file.
 */
export function mergeGlobalConfigLayer(globalDocument: unknown, hostDocument: unknown): Record<string, unknown> {
  const host = isPlainRecord(hostDocument) ? hostDocument : {};
  if (!isPlainRecord(globalDocument)) return host;
  return mergeRecords(portableSubset(withoutPerson(globalDocument), []), host);
}

/** Every root key the config accepts, so a caller can enumerate without importing the parser's internals. */
export function configRootKeys(): readonly string[] {
  return ROOT_KEYS;
}

const KEY_SEPARATOR = '.';

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/**
 * Every key path a parsed document actually sets, as dotted strings.
 *
 * A settings surface needs to tell "this file set this key" from "this file is
 * silent about it", and the parsed `PoConfig` cannot answer: an absent file
 * reads as `{ projectTrust: 'ask' }` and `parsePoConfig` always returns all
 * known root keys, some undefined. So the question is asked of the raw document
 * instead, before any defaulting has happened.
 *
 * Leaves only. A list is a leaf because it is replaced whole, and an empty
 * record sets nothing.
 */
export function configLeafKeys(value: unknown, prefix: readonly string[] = []): string[] {
  if (!isPlainRecord(value)) return prefix.length > 0 ? [prefix.join(KEY_SEPARATOR)] : [];
  const keys = Object.keys(value);
  if (keys.length === 0) return prefix.length > 0 ? [prefix.join(KEY_SEPARATOR)] : [];
  return keys.flatMap((key) => configLeafKeys(value[key], [...prefix, key]));
}

/** The value a key path points at, or undefined when any step is missing. */
export function valueAtKeyPath(value: unknown, keyPath: readonly string[]): unknown {
  let current: unknown = value;
  for (const segment of keyPath) {
    if (!isPlainRecord(current)) return undefined;
    current = current[segment];
  }
  return current;
}
