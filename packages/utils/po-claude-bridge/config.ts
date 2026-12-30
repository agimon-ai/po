// User-facing extension config. Ported from the OMP bridge with Pi paths.
// Loaded once at extension registration from ~/.pi/agent/claude-bridge.json and
// the project .pi/claude-bridge.json, project overriding global.

import type { SettingSource } from '@anthropic-ai/claude-agent-sdk';
import { Result, Schema } from 'effect';

import type { BridgeLogger } from './debug.js';
import type { ConfigHost } from './host.js';

export interface Config {
  askClaude?: {
    enabled?: boolean;
    name?: string;
    label?: string;
    description?: string;
    defaultMode?: 'full' | 'read' | 'none';
    defaultIsolated?: boolean;
    allowFullMode?: boolean;
    appendSkills?: boolean;
  };
  /** Low-level Claude Agent SDK plumbing. Most users won't need these. */
  provider?: {
    promptCacheTtl?: 'auto' | '5m' | '1h';
    appendSystemPrompt?: boolean;
    settingSources?: SettingSource[];
    strictMcpConfig?: boolean;
    pathToClaudeCodeExecutable?: string;
    plan?: 'pro' | 'max';
    longContextExtraUsage?: boolean;
  };
}

const record = Schema.Record(Schema.String, Schema.Unknown);
const decodeRecord = Schema.decodeUnknownResult(record, { reportInput: false });
const decodeFile = Schema.decodeUnknownResult(Schema.fromJsonString(record), { reportInput: false });

function decodeField<S extends Schema.ConstraintDecoder<unknown>>(schema: S) {
  return Schema.decodeUnknownResult(Schema.optionalKey(schema), { reportInput: false });
}

const decodeBoolean = decodeField(Schema.Boolean);
const decodeString = decodeField(Schema.String);
const askClaudeFields = {
  enabled: decodeBoolean,
  name: decodeString,
  label: decodeString,
  description: decodeString,
  defaultMode: decodeField(Schema.Literals(['full', 'read', 'none'])),
  defaultIsolated: decodeBoolean,
  allowFullMode: decodeBoolean,
  appendSkills: decodeBoolean,
};
const providerFields = {
  promptCacheTtl: decodeField(Schema.Literals(['auto', '5m', '1h'])),
  appendSystemPrompt: decodeBoolean,
  settingSources: decodeField(Schema.Array(Schema.Literals(['user', 'project', 'local'])).pipe(Schema.mutable)),
  strictMcpConfig: decodeBoolean,
  pathToClaudeCodeExecutable: decodeString,
  plan: decodeField(Schema.Literals(['pro', 'max'])),
  longContextExtraUsage: decodeBoolean,
};

function warnConfig(path: string, field?: string, logger?: Pick<BridgeLogger, 'warn'>): void {
  // Only log known paths, never render validation errors or config input.
  logger?.warn(`claude-bridge: invalid config ${path}${field ? ` (${field})` : ''}`);
}

type Fields<T> = { [K in keyof T]-?: (input: unknown) => Result.Result<T[K], Schema.SchemaError> };

function decodeSection<T extends object>(
  config: Record<string, unknown>,
  path: string,
  section: keyof Config,
  fields: Fields<T>,
  permissionFields: readonly (keyof T)[] = [],
  logger?: Pick<BridgeLogger, 'warn'>,
): { value: Partial<T>; invalidPermissions: boolean } {
  const value: Partial<T> = {};
  if (!Object.hasOwn(config, section)) return { value, invalidPermissions: false };
  const decoded = decodeRecord(config[section]);
  if (Result.isFailure(decoded)) {
    warnConfig(path, section, logger);
    return { value, invalidPermissions: section === 'askClaude' };
  }
  let invalidPermissions = false;
  for (const key in fields) {
    if (!Object.hasOwn(decoded.success, key)) continue;
    const field = fields[key](decoded.success[key]);
    if (Result.isSuccess(field)) {
      value[key] = field.success;
    } else {
      warnConfig(path, `${section}.${key}`, logger);
      invalidPermissions ||= permissionFields.includes(key);
    }
  }
  return { value, invalidPermissions };
}

function readConfigFile(
  path: string,
  fs: ConfigHost['fs'],
  logger?: Pick<BridgeLogger, 'warn'>,
): { config?: Config; invalidPermissions: boolean } {
  let text: string;
  try {
    // Distinguish a missing file from an existing but unreadable file (including a broken symlink).
    if (!fs.lstatSync(path, { throwIfNoEntry: false })) return { invalidPermissions: false };
    text = fs.readFileSync(path, 'utf-8');
  } catch {
    warnConfig(path, undefined, logger);
    return { invalidPermissions: true };
  }
  const decoded = decodeFile(text);
  if (Result.isFailure(decoded)) {
    warnConfig(path, undefined, logger);
    return { invalidPermissions: true };
  }
  const askClaude = decodeSection<NonNullable<Config['askClaude']>>(
    decoded.success,
    path,
    'askClaude',
    askClaudeFields,
    ['enabled', 'allowFullMode', 'defaultMode'],
    logger,
  );
  return {
    config: {
      askClaude: askClaude.value,
      provider: decodeSection<NonNullable<Config['provider']>>(
        decoded.success,
        path,
        'provider',
        providerFields,
        [],
        logger,
      ).value,
    },
    invalidPermissions: askClaude.invalidPermissions,
  };
}

export function loadConfig(
  cwd: string,
  host: ConfigHost,
  homeDir: string = host.homeDir(),
  logger?: Pick<BridgeLogger, 'warn'>,
): Config {
  const globalPath = host.path.join(homeDir, '.pi', 'agent', 'claude-bridge.json');
  const projectPath = host.path.join(cwd, '.pi', 'claude-bridge.json');
  const global = readConfigFile(globalPath, host.fs, logger);
  const project = readConfigFile(projectPath, host.fs, logger);
  const askClaude = { ...global.config?.askClaude, ...project.config?.askClaude };
  if (askClaude.defaultMode === 'full' && askClaude.allowFullMode === false) {
    const overrides = project.config?.askClaude;
    warnConfig(
      overrides?.defaultMode !== undefined || overrides?.allowFullMode !== undefined ? projectPath : globalPath,
      'askClaude.defaultMode / askClaude.allowFullMode',
      logger,
    );
    askClaude.enabled = false;
  }
  if (global.invalidPermissions || project.invalidPermissions) askClaude.enabled = false;
  return {
    askClaude,
    provider: { ...global.config?.provider, ...project.config?.provider },
  };
}
