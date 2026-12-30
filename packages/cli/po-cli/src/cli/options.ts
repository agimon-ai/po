import { defaultDomainsForPreset } from '@agimon-ai/po-config/domains';
import { type PoLogLevel } from '@agimon-ai/po-contract/observability';
import type { ThinkingLevel } from '@agimon-ai/po-core/sessionProtocol';

import { cliHost } from '../bin/hostBootstrap';
import type { ParsedHarnessArgs } from '../composition/types/harness';
import { createHarnessProgram, harnessArguments } from './harnessProgram';
import { cliText } from './locale';
import {
  DEFAULT_PRESET,
  DOMAINS_OPTION,
  PRESET_OPTION,
  MODE_OPTION,
  PROFILE_OPTION,
  parseCsv,
  parseModes,
  parsePreset,
  parseProfileValue,
  resolveAdditionalDirectories,
  resolveInheritedModes,
  resolveInheritedPreset,
  resolveInheritedProfile,
} from './matrixOptions';

const NO_DOMAINS_OPTION = '--no-domains';
const HELP_OPTION = '--help';
const HELP_SHORT_OPTION = '-h';
const VERSION_OPTION = '--version';
const VERSION_SHORT_OPTION = '-v';

/**
 * Answers `--help` and `--version` without reading the environment.
 *
 * The caller only looks at `help` and `version` for these, and never launches,
 * so the options carry defaults rather than a resolved matrix. This exists so a
 * stale export cannot break the one command that explains how to fix it.
 */
function parseInformationalArgs(args: string[], currentDirectory: string): ParsedHarnessArgs | undefined {
  const help = args.some((arg) => arg === HELP_OPTION || arg === HELP_SHORT_OPTION);
  const version = args.some((arg) => arg === VERSION_OPTION || arg === VERSION_SHORT_OPTION || arg === '-V');
  if (!help && !version) return undefined;
  return {
    options: {
      cwd: currentDirectory,
      profile: undefined,
      domains: [],
      preset: DEFAULT_PRESET,
      explain: false,
      emitMcp: undefined,
      pluginDirectories: [],
      additionalDirectories: [],
      allowProtectedWrites: false,
      mcp: true,
      agents: true,
      launch: {},
    },
    unknownArgs: [],
    help,
    version,
  };
}

export function parseHarnessArgs(
  args: string[],
  environment: Record<string, string | undefined> = process.env,
  currentDirectory = process.cwd(),
  defaultPreset: string = DEFAULT_PRESET,
  defaultDomains?: readonly string[],
  defaultProfile?: string,
): ParsedHarnessArgs {
  const boundary = args.indexOf('--');
  const input = boundary < 0 ? args : args.slice(0, boundary);
  const informational = parseInformationalArgs(input, currentDirectory);
  if (informational) return informational;

  // An inherited profile wins: a nested run stays on the persona its parent
  // chose rather than snapping back to the repository default.
  let profile = resolveInheritedProfile(environment) ?? defaultProfile;
  let preset = resolveInheritedPreset(environment, defaultPreset);
  let modes = resolveInheritedModes(environment);
  const domains: string[] = [];
  let domainsDisabled = false;
  const command = createHarnessProgram();
  const provided = new Set<string>();
  function once(name: string): void {
    if (provided.has(name))
      throw new Error(cliText('cli.error.duplicateOption', '{value1} can only be provided once', { value1: name }));
    provided.add(name);
  }
  command.on('option:profile', (value: string) => {
    once(PROFILE_OPTION);
    profile = parseProfileValue(value, PROFILE_OPTION);
  });
  command.on('option:preset', (value: string) => {
    once(PRESET_OPTION);
    preset = parsePreset(value, PRESET_OPTION);
  });
  command.on('option:mode', (value: string) => {
    once(MODE_OPTION);
    modes = parseModes(value, MODE_OPTION);
  });
  command.on('option:domains', (value: string) => domains.push(...parseCsv(value)));
  command.on('option:no-domains', () => {
    domainsDisabled = true;
  });
  const { operands, unknown } = command.parseOptions(harnessArguments(command, input));
  const unknownArgs = [...operands, ...unknown, ...(boundary < 0 ? [] : args.slice(boundary))];
  const {
    cwd: directory,
    pluginDir: pluginDirectoryValues = [],
    addDir: additionalDirectoryValues = [],
    provider,
    model,
    thinking,
    systemPrompt,
    appendSystemPrompt = [],
    allowProtectedWrites = false,
    mcp = true,
    agents = true,
    explain = false,
    emitMcp: output,
    logLevel,
  } = command.opts<{
    cwd?: string;
    pluginDir?: string[];
    addDir?: string[];
    provider?: string;
    model?: string;
    thinking?: string;
    systemPrompt?: string;
    appendSystemPrompt?: string[];
    allowProtectedWrites?: boolean;
    mcp?: boolean;
    agents?: boolean;
    explain?: boolean;
    emitMcp?: string;
    logLevel?: PoLogLevel;
  }>();
  const cwd = directory === undefined ? currentDirectory : cliHost.path.resolve(currentDirectory, directory);
  const emitMcp = output === undefined ? undefined : cliHost.path.resolve(currentDirectory, output);
  if (domainsDisabled && domains.length > 0) {
    throw new Error(
      cliText('cli.error.incompatibleOptions', '{value1} cannot be combined with {value2}', {
        value1: NO_DOMAINS_OPTION,
        value2: DOMAINS_OPTION,
      }),
    );
  }
  if (!domainsDisabled && domains.length === 0 && pluginDirectoryValues.length === 0) {
    domains.push(...defaultDomainsForPreset(preset, environment, defaultDomains));
  }
  return {
    options: {
      cwd,
      profile,
      domains,
      preset,
      ...(modes === undefined ? {} : { modes }),
      explain,
      emitMcp,
      pluginDirectories: pluginDirectoryValues.map((value) => cliHost.path.resolve(currentDirectory, value)),
      additionalDirectories: [
        ...new Set([
          ...resolveAdditionalDirectories(environment, currentDirectory),
          ...additionalDirectoryValues.map((value) => cliHost.path.resolve(currentDirectory, value)),
        ]),
      ],
      allowProtectedWrites,
      mcp,
      agents,
      launch: {
        ...(provider === undefined ? {} : { provider }),
        ...(model === undefined ? {} : { model }),
        // The session host rejects an unknown level at admission.
        ...(thinking === undefined ? {} : { thinking: thinking as ThinkingLevel }),
        ...(systemPrompt === undefined ? {} : { systemPrompt }),
        ...(appendSystemPrompt.length === 0 ? {} : { appendSystemPrompt }),
      },
      ...(logLevel === undefined ? {} : { logLevel }),
    },
    unknownArgs,
    help: false,
    version: false,
  };
}
