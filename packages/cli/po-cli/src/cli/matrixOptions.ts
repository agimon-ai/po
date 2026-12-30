import { ModeIdSchema } from '@agimon-ai/po-mode/mode';
import { Value } from 'typebox/value';

import { path, pathDelimiter } from '../bin/hostBootstrap';
import { cliText } from './locale';

/**
 * One variable per axis.
 *
 * These used to come in pairs, `PO_PI_*` for what the caller selected and
 * `PO_*` for what the harness resolved and published, with the second
 * outranking the first. A nested run still inherits its launcher's choice under
 * one name, because the launcher projects into the child environment and
 * overwrites the same key. Two names for one value only ever meant two ways to
 * disagree.
 */
export const PO_PROFILE_ENV = 'PO_PROFILE';
export const PO_DOMAINS_ENV = 'PO_DOMAINS';
export const PO_PRESET_ENV = 'PO_PRESET';
export const PO_MODE_ENV = 'PO_MODE';
export const PO_ADDITIONAL_DIRECTORIES_ENV = 'PO_ADDITIONAL_DIRS';

/** Removed spellings of the preset axis, reported rather than honored. */
export const REMOVED_PO_LAYER_ENV = 'PO_LAYER';
export const RETIRED_PRESET_ENV = 'PO_MAJOR_MODE'; // retired-name

/**
 * The whole retired namespace, reported rather than ignored.
 *
 * A prefix scan rather than a constant per variable: there were 28 of them, and
 * a list maintained by hand is a list that misses one. A stale
 * `export AGENT_HARNESS_DOMAINS=x` in a shell profile would otherwise
 * silently start the session on the default domains.
 */
const RETIRED_ENV_PREFIX = 'AGENT_HARNESS_';
const CURRENT_ENV_PREFIX = 'PO_';

export const PROFILE_OPTION = '--profile';
export const DOMAIN_OPTION = '--domain';
export const DOMAINS_OPTION = '--domains';
/** The preset flag. `--mode` selects modes. */
export const PRESET_OPTION = '--preset';
export const RETIRED_PRESET_OPTION = '--major-mode'; // retired-name
export const MODE_OPTION = '--mode';
export const ADD_DIRECTORY_OPTION = '--add-dir';
export const REMOVED_LAYER_OPTION = '--layer';
export const REMOVED_LAYERS_OPTION = '--layers';
export const REMOVED_TARGET_OPTION = '--target';

export const DEFAULT_PRESET = 'copilot';
export const DEFAULT_DOMAIN = 'default';

const CSV_DELIMITER = ',';
const OPTION_PREFIX = '--';

export interface OptionMatch {
  value: string;
  /** Index of the last argument consumed, for the caller's loop cursor. */
  nextIndex: number;
  /** True for `--name=value`. Callers that re-emit an option preserve the form. */
  inline: boolean;
}

/**
 * Reads `--name value` or `--name=value`, returning undefined for anything else.
 *
 * A value starting with `--` is rejected rather than consumed, so
 * `--profile --explain` reports a missing value instead of swallowing the next
 * flag. In compatibility mode this is also what stops the `--` provider
 * delimiter being taken as a matrix value.
 */
export function readOption(args: string[], index: number, name: string): OptionMatch | undefined {
  // Callers walk `args` by index, so this is always in range.
  const arg = args[index]!;
  if (arg === name) {
    const value = args[index + 1];
    if (!value || value.startsWith(OPTION_PREFIX))
      throw new Error(cliText('cli.error.missingValue', '{value1} requires a value', { value1: name }));
    return { value, nextIndex: index + 1, inline: false };
  }
  const inlinePrefix = `${name}=`;
  if (!arg.startsWith(inlinePrefix)) return undefined;
  const value = arg.slice(inlinePrefix.length);
  if (!value) throw new Error(cliText('cli.error.missingValue', '{value1} requires a value', { value1: name }));
  return { value, nextIndex: index, inline: true };
}

/** Matches `--name` or `--name=value`, for reporting options that were removed. */
export function matchesOption(arg: string, name: string): boolean {
  return arg === name || arg.startsWith(`${name}=`);
}

export function parseCsv(value: string): string[] {
  return value
    .split(CSV_DELIMITER)
    .map((item) => item.trim())
    .filter(Boolean);
}

export function parseRequiredCsv(value: string, option: string): string[] {
  const values = parseCsv(value);
  if (values.length === 0)
    throw new Error(cliText('cli.error.missingValue', '{value1} requires a value', { value1: option }));
  return values;
}

export function parsePreset(value: string, source: string): string {
  const preset = value.trim();
  if (!preset) throw new Error(cliText('cli.error.missingValue', '{value1} requires a value', { value1: source }));
  if (preset.includes(CSV_DELIMITER))
    throw new Error(cliText('cli.error.onePreset', '{value1} accepts one preset name', { value1: source }));
  return preset;
}

export function parseProfileValue(value: string, source: string): string {
  if (value.includes(CSV_DELIMITER))
    throw new Error(cliText('cli.error.oneProfile', '{value1} accepts one profile name', { value1: source }));
  if (!value.trim())
    throw new Error(cliText('cli.error.missingValue', '{value1} requires a value', { value1: source }));
  return value;
}

/** Pi's old `--mode` values. Refused so a stale `po --mode json` fails instead of naming a mode. */
const RESERVED_MODE_IDS = new Set(['text', 'json', 'rpc']);

/**
 * Mode ids from `--mode` or `PO_MODE`, comma separated.
 *
 * ponytail: checks the id shape and the reserved words only; an unknown id is
 * ignored by the session. Upgrade: validate against `po/mode-catalog`.
 */
export function parseModes(value: string, source: string): string[] {
  const modes = parseRequiredCsv(value, source);
  for (const mode of modes) {
    if (RESERVED_MODE_IDS.has(mode))
      throw new Error(
        cliText(
          'cli.error.invalidMode',
          '{value1} selects modes; {value2} is not a mode. Use ids such as {value3} plan,help.',
          { value1: source, value2: mode, value3: MODE_OPTION },
        ),
      );
    if (!Value.Check(ModeIdSchema, mode))
      throw new Error(
        cliText('cli.error.invalidModeId', '{value1} {value2}: not a mode id', {
          value1: source,
          value2: String(mode),
        }),
      );
  }
  return [...new Set(modes)];
}

/** The modes a run inherits from its environment, if any. */
export function resolveInheritedModes(environment: Record<string, string | undefined>): string[] | undefined {
  const inherited = environment[PO_MODE_ENV];
  return inherited ? parseModes(inherited, PO_MODE_ENV) : undefined;
}

/**
 * Reports any variable left over from the retired `AGENT_HARNESS_*` namespace.
 *
 * Called before anything reads the environment, so a stale export fails the
 * session instead of being quietly outvoted by a default. Both prefixes are
 * built from the constants above rather than written inline, because a
 * search-and-replace over this repository is exactly what retired the old one.
 */
export function assertNoRetiredEnvironment(environment: Record<string, string | undefined>): void {
  const stale = Object.keys(environment)
    .filter((key) => key.startsWith(RETIRED_ENV_PREFIX))
    .sort();
  if (stale.length === 0) return;
  const replacements = stale.map((key) => `${key} -> ${CURRENT_ENV_PREFIX}${key.slice(RETIRED_ENV_PREFIX.length)}`);
  throw new Error(
    cliText(
      'cli.error.retiredEnvironment',
      'The {value1}* environment was replaced by {value2}*. Unset or rename: {value3}',
      { value1: RETIRED_ENV_PREFIX, value2: CURRENT_ENV_PREFIX, value3: replacements.join(', ') },
    ),
  );
}

/**
 * The preset a nested run inherits from its launcher, or the default.
 *
 * The removed spelling throws rather than being ignored. A stale
 * `export PO_LAYER=dev` left in a shell profile would otherwise silently
 * select `copilot`, which is the exact confusion the rename removed.
 */
export function resolveInheritedPreset(
  environment: Record<string, string | undefined>,
  defaultPreset: string = DEFAULT_PRESET,
): string {
  assertNoRetiredEnvironment(environment);
  if (environment[RETIRED_PRESET_ENV] !== undefined) {
    throw new Error(
      cliText('cli.error.replacedOption', '{value1} was replaced by {value2}', {
        value1: RETIRED_PRESET_ENV,
        value2: PO_PRESET_ENV,
      }),
    );
  }
  if (environment[REMOVED_PO_LAYER_ENV]) {
    throw new Error(
      cliText('cli.error.replacedOption', '{value1} was replaced by {value2}', {
        value1: REMOVED_PO_LAYER_ENV,
        value2: PO_PRESET_ENV,
      }),
    );
  }
  const inherited = environment[PO_PRESET_ENV];
  return parsePreset(inherited || defaultPreset, inherited ? PO_PRESET_ENV : 'defaultPreset');
}

/** The profile a run inherits from its environment, validated once up front. */
export function resolveInheritedProfile(environment: Record<string, string | undefined>): string | undefined {
  const inherited = environment[PO_PROFILE_ENV] || undefined;
  if (inherited?.includes(CSV_DELIMITER))
    throw new Error(cliText('cli.error.oneProfile', '{value1} accepts one profile name', { value1: PO_PROFILE_ENV }));
  return inherited;
}

/** Directories inherited from the launcher environment. */
export function resolveAdditionalDirectories(
  environment: Record<string, string | undefined>,
  baseDirectory: string,
): string[] {
  return (environment[PO_ADDITIONAL_DIRECTORIES_ENV] ?? '')
    .split(pathDelimiter)
    .filter(Boolean)
    .map((directory) => path.resolve(baseDirectory, directory));
}
