import { readPoConfig } from '@agimon-ai/po-config/config';
import { loadDomainsAsync } from '@agimon-ai/po-config/domains';
import { HARNESS_STATE_KEYS } from '@agimon-ai/po-config/harnessState';
import { readPresetsConfig } from '@agimon-ai/po-config/presets';
import { loadProfileCatalogAsync } from '@agimon-ai/po-config/profiles';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';

import { cliHost } from '../bin/hostBootstrap';
import { HARNESS_STATE_POINTER, readHarnessState } from '../composition/harnessState';
import { resolveWorkspaceRoot } from '../composition/repository';
import type { HarnessFailureReporter } from '../composition/runtimeLogSinkTelemetry';
import type { HarnessOptions } from '../composition/types/harness';
import { cliText } from './locale';
import { parseHarnessArgs } from './options';

export interface ResolveHarnessOptionsInput {
  /** Raw launcher arguments, as the binary received them. */
  args: readonly string[];
  environment?: Record<string, string | undefined>;
  cwd?: string;
  /** Reads configuration from this root instead of the checkout's own. */
  configRoot?: string;
  /** Reports a malformed inherited harness state without failing the run. */
  report?: HarnessFailureReporter;
}

/**
 * Settles the configuration root and the full option matrix for one run.
 *
 * Two passes are required: the first reads --cwd without touching repository
 * configuration, which keeps a run resolvable even when presets.yaml is
 * malformed, and the second applies the defaults that root supplies. Nested
 * runs inherit harness state only inside the originating workspace.
 */
export async function resolveHarnessOptions(input: ResolveHarnessOptionsInput): Promise<HarnessOptions> {
  const parentEnvironment = input.environment ?? process.env;
  const cwd = input.cwd ?? process.cwd();
  const args = [...input.args];

  const initial = parseHarnessArgs(args, {}, cwd);
  // Po no longer forwards arguments to Pi, so an unclaimed one is a mistake, not a passthrough.
  if (initial.unknownArgs.length > 0)
    throw new Error(
      cliText('cli.error.unknownOption', 'Unknown option {value1}', { value1: initial.unknownArgs.join(' ') }),
    );
  const repoRoot = await resolveWorkspaceRoot(initial.options.cwd);
  const inheritedRoot = readHarnessState(parentEnvironment, input.report).root;
  let environment = parentEnvironment;
  if (inheritedRoot && cliHost.path.resolve(inheritedRoot) !== repoRoot) {
    // Match fresh server sessions: neither the state file nor its environment mirrors belong to this checkout.
    environment = { ...parentEnvironment };
    for (const key of [HARNESS_STATE_POINTER, ...Object.values(HARNESS_STATE_KEYS)]) delete environment[key];
  }
  const homeDirectory = initial.options.homeDirectory ?? environment.HOME ?? cliHost.homeDirectory;
  const configRoot = input.configRoot ?? repoRoot;
  const configFiles = cliHost.files(configRoot);
  const defaults = (
    await readPoConfig(configFiles, configRoot, BACKGROUND_CONTEXT, {
      homeDirectory,
      environment,
      path: cliHost.path,
    })
  ).selection;
  const selectedEnvironment = { ...environment };
  for (const axis of ['preset', 'domains', 'profile'] as const) {
    const value = defaults?.[axis];
    if (value !== undefined && selectedEnvironment[HARNESS_STATE_KEYS[axis]] === undefined)
      selectedEnvironment[HARNESS_STATE_KEYS[axis]] = Array.isArray(value) ? value.join(',') : value;
  }
  const defaultPreset = (
    await readPresetsConfig(configFiles, configRoot, BACKGROUND_CONTEXT, {
      homeDirectory,
      environment,
      path: cliHost.path,
    })
  ).defaultPreset;
  const defaultDomains = (
    await loadDomainsAsync(
      configFiles,
      configRoot,
      BACKGROUND_CONTEXT,
      homeDirectory,
      environment,
      undefined,
      cliHost.path,
    )
  ).defaultDomains;
  let parsed = parseHarnessArgs(args, selectedEnvironment, cwd, defaultPreset, defaultDomains);
  // The catalog default is the lowest-priority profile source. Read it only when no flag, parent session
  // or config.yaml selection named one, so a profile only a plugin can supply never trips a file-only check.
  if (parsed.options.profile === undefined) {
    const defaultProfile = (
      await loadProfileCatalogAsync(
        cliHost.files(configRoot),
        configRoot,
        BACKGROUND_CONTEXT,
        homeDirectory,
        environment,
        cliHost.path,
      )
    ).defaultProfile;
    if (defaultProfile !== undefined)
      parsed = parseHarnessArgs(args, selectedEnvironment, cwd, defaultPreset, defaultDomains, defaultProfile);
  }
  return {
    repoRoot,
    ...(input.configRoot === undefined ? {} : { configRoot }),
    ...parsed.options,
    homeDirectory,
    ...(input.environment === undefined && environment === parentEnvironment ? {} : { environment }),
  };
}
