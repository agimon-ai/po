import type { HarnessState } from '../../types/config';
import type { ConfigPath } from '../../types/configPath';

/**
 * The codec between harness state and the environment.
 *
 * Decoding exists for processes that were started without a state file: a
 * nested run, a third-party spawn, or anything older than the store. Encoding
 * exists because shell launchers and packages that do not
 * depend on this one can only read an environment. Ownership, persistence and
 * mutation belong to harnessStore.ts; nothing here touches disk or holds state.
 */

const DEFAULT_PRESET = 'copilot';
const DISABLED_FLAG = '0';

/**
 * State that lives in the file only.
 *
 * These are JSON documents that every spawned process would otherwise copy in
 * its environment. Profile defaults are read from the store, while Config
 * publishes the MCP projection through
 * the session-scoped Effect registry.
 */
export const FILE_ONLY_STATE_FIELDS: ReadonlySet<keyof HarnessState> = new Set([
  'profileEnvironment',
  'mcpProjection',
  // One entry per composed package. Nothing that spawns a process needs it,
  // and putting a map that size in front of every exec would cost far more
  // than the one surface that reads it is worth.
  'packageAttribution',
  // The persona's presentation. The icon is a base64 data URL, which has no
  // business in front of every exec, and nothing that spawns a process reads it.
  'profileIdentity',
  'profileVoice',
]);

export type HarnessStateParseReporter = (key: string, error: unknown) => void;

export const HARNESS_STATE_KEYS = {
  root: 'PO_ROOT',
  preset: 'PO_PRESET',
  temporaryDirectory: 'PO_TEMP_DIR',
  domains: 'PO_DOMAINS',
  layers: 'PO_LAYERS',
  compositionFingerprint: 'PO_COMPOSITION_FINGERPRINT',
  profile: 'PO_PROFILE',
  profileEnvironment: 'PO_PROFILE_ENV',
  skillDirectories: 'PO_SKILL_DIRS',
  agentDirectories: 'PO_AGENT_DIRS',
  additionalDirectories: 'PO_ADDITIONAL_DIRS',
  childExtensions: 'PO_CHILD_EXTENSIONS',
  pluginDirectories: 'PO_PLUGIN_DIRS',
  mcpConfigPath: 'PO_MCP_CONFIG',
  personaFile: 'PO_PERSONA_FILE',
  agents: 'PO_AGENTS_ENABLED',
  mcp: 'PO_MCP_ENABLED',
  allowProtectedWrites: 'PO_ALLOW_PROTECTED_WRITES',
} as const;

function splitCsv(value: string | undefined): string[] {
  return (
    value
      ?.split(',')
      .map((item) => item.trim())
      .filter(Boolean) ?? []
  );
}

// Effect Path exposes the directory separator, not the host path-list delimiter.
function pathDelimiter(path: ConfigPath): string {
  return path.sep === '\\' ? ';' : ':';
}

function splitPaths(path: ConfigPath, value: string | undefined): string[] {
  return (
    value
      ?.split(pathDelimiter(path))
      .map((item) => item.trim())
      .filter(Boolean) ?? []
  );
}

function parseFlag(value: string | undefined): boolean {
  return value !== DISABLED_FLAG;
}

function parseStringRecord(
  value: string | undefined,
  key: string,
  report?: HarnessStateParseReporter,
): Record<string, string> {
  if (!value) return {};
  try {
    const parsed = JSON.parse(value) as unknown;
    if (typeof parsed !== 'object' || parsed === null || Array.isArray(parsed)) return {};
    return Object.fromEntries(
      Object.entries(parsed).filter((entry): entry is [string, string] => typeof entry[1] === 'string'),
    );
  } catch (error) {
    report?.(key, error);
    return {};
  }
}

function parseStringList(value: string | undefined, key: string, report?: HarnessStateParseReporter): string[] {
  if (!value) return [];
  try {
    const parsed = JSON.parse(value) as unknown;
    return Array.isArray(parsed) ? parsed.filter((item): item is string => typeof item === 'string') : [];
  } catch (error) {
    report?.(key, error);
    return [];
  }
}

export function readHarnessState(
  environment: Readonly<Record<string, string | undefined>>,
  report: HarnessStateParseReporter | undefined,
  path: ConfigPath,
): HarnessState {
  const keys = HARNESS_STATE_KEYS;
  return {
    root: environment[keys.root] || undefined,
    preset: environment[keys.preset] || DEFAULT_PRESET,
    temporaryDirectory: environment[keys.temporaryDirectory] || undefined,
    domains: splitCsv(environment[keys.domains]),
    layers: splitCsv(environment[keys.layers]),
    compositionFingerprint: environment[keys.compositionFingerprint] || undefined,
    profile: environment[keys.profile] || undefined,
    profileEnvironment: parseStringRecord(environment[keys.profileEnvironment], keys.profileEnvironment, report),
    skillDirectories: splitPaths(path, environment[keys.skillDirectories]),
    agentDirectories: splitPaths(path, environment[keys.agentDirectories]),
    additionalDirectories: splitPaths(path, environment[keys.additionalDirectories]),
    childExtensions: parseStringList(environment[keys.childExtensions], keys.childExtensions, report),
    pluginDirectories: splitPaths(path, environment[keys.pluginDirectories]),
    mcpConfigPath: environment[keys.mcpConfigPath] || undefined,
    personaFile: environment[keys.personaFile] || undefined,
    agents: parseFlag(environment[keys.agents]),
    mcp: parseFlag(environment[keys.mcp]),
    allowProtectedWrites: parseFlag(environment[keys.allowProtectedWrites]),
  };
}

/**
 * Publishes a state patch into an environment.
 *
 * Takes the environment rather than assuming `process.env`, because the
 * launcher builds a child environment and Po Team builds a spawn snapshot;
 * neither should mutate its own process to describe another one.
 *
 * Fields in FILE_ONLY_FIELDS are skipped: the file carries them, and a reader
 * that needs them reads the store.
 */
export function projectHarnessEnvironment(
  patch: Partial<HarnessState>,
  environment: Record<string, string | undefined> = {},
  path: ConfigPath,
): Record<string, string | undefined> {
  const assign = (key: string, value: string | undefined): void => {
    if (value === undefined) delete environment[key];
    else environment[key] = value;
  };
  const assignFlag = (key: string, value: boolean): void => assign(key, value ? '1' : DISABLED_FLAG);
  const keys = HARNESS_STATE_KEYS;

  if ('root' in patch) assign(keys.root, patch.root);
  if ('preset' in patch) assign(keys.preset, patch.preset);
  if ('temporaryDirectory' in patch) assign(keys.temporaryDirectory, patch.temporaryDirectory);
  if ('domains' in patch) assign(keys.domains, patch.domains?.join(','));
  if ('layers' in patch) assign(keys.layers, patch.layers?.join(','));
  if ('compositionFingerprint' in patch) assign(keys.compositionFingerprint, patch.compositionFingerprint);
  if ('profile' in patch) assign(keys.profile, patch.profile);
  if ('skillDirectories' in patch) assign(keys.skillDirectories, patch.skillDirectories?.join(pathDelimiter(path)));
  if ('agentDirectories' in patch) assign(keys.agentDirectories, patch.agentDirectories?.join(pathDelimiter(path)));
  if ('additionalDirectories' in patch) {
    assign(keys.additionalDirectories, patch.additionalDirectories?.join(pathDelimiter(path)));
  }
  if ('childExtensions' in patch) assign(keys.childExtensions, JSON.stringify(patch.childExtensions ?? []));
  if ('pluginDirectories' in patch) assign(keys.pluginDirectories, patch.pluginDirectories?.join(pathDelimiter(path)));
  if ('mcpConfigPath' in patch) assign(keys.mcpConfigPath, patch.mcpConfigPath);
  if ('personaFile' in patch) assign(keys.personaFile, patch.personaFile);
  if (patch.agents !== undefined) assignFlag(keys.agents, patch.agents);
  if (patch.mcp !== undefined) assignFlag(keys.mcp, patch.mcp);
  if (patch.allowProtectedWrites !== undefined) assignFlag(keys.allowProtectedWrites, patch.allowProtectedWrites);
  return environment;
}
