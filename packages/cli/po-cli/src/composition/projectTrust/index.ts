import {
  readPoConfig as readSharedPoConfig,
  readPoConfigLenient as readSharedPoConfigLenient,
} from '@agimon-ai/po-config/config';
import type { ConfigDiagnostic, PoSelectionConfig, ProjectTrust } from '@agimon-ai/po-config/types';
import { BACKGROUND_CONTEXT, getOrThrow, writeFileAtomic } from '@agimon-ai/po-core/platform';

import { cliHost } from '../../bin/hostBootstrap';

const APPROVE_OPTION = '--approve';
const APPROVE_SHORT_OPTION = '-a';
const NO_APPROVE_OPTION = '--no-approve';
const NO_APPROVE_SHORT_OPTION = '-na';
const PROJECT_TRUST_ALWAYS: ProjectTrust = 'always';
const PROJECT_TRUST_NEVER: ProjectTrust = 'never';
const TRUSTED_WORKSPACES_FILE = cliHost.path.join('build', 'trusted-workspaces.json');

export type { ProjectTrust };

export interface PoConfig {
  projectTrust: ProjectTrust;
  /** The matrix the repository declares by default, read by `po sync`. */
  selection?: PoSelectionConfig;
}

export async function loadPoConfig(repoRoot: string): Promise<PoConfig> {
  const config = await readSharedPoConfig(cliHost.files(repoRoot), repoRoot, BACKGROUND_CONTEXT, {
    homeDirectory: cliHost.homeDirectory,
    path: cliHost.path,
  });
  return { projectTrust: config.projectTrust, selection: config.selection };
}

/**
 * Reads the config the way `po sync` needs it: an unknown key is reported
 * rather than fatal, so a config written for a different version cannot break
 * a build. `po doctor` runs the strict read above.
 */
export async function loadPoConfigLenient(
  repoRoot: string,
  homeDirectory?: string,
): Promise<{ config: PoConfig; diagnostics: ConfigDiagnostic[] }> {
  const { config, diagnostics } = await readSharedPoConfigLenient(
    cliHost.files(repoRoot),
    repoRoot,
    BACKGROUND_CONTEXT,
    {
      homeDirectory: homeDirectory ?? cliHost.homeDirectory,
      path: cliHost.path,
    },
  );
  return { config: { projectTrust: config.projectTrust, selection: config.selection }, diagnostics };
}

export function hasProjectTrustOption(piArgs: string[]): boolean {
  return piArgs.some((argument) =>
    [APPROVE_OPTION, APPROVE_SHORT_OPTION, NO_APPROVE_OPTION, NO_APPROVE_SHORT_OPTION].includes(argument),
  );
}

export function applyProjectTrust(piArgs: string[], config: PoConfig): string[] {
  if (hasProjectTrustOption(piArgs)) {
    return [...piArgs];
  }
  if (config.projectTrust === PROJECT_TRUST_ALWAYS) return [APPROVE_OPTION, ...piArgs];
  if (config.projectTrust === PROJECT_TRUST_NEVER) return [NO_APPROVE_OPTION, ...piArgs];
  return [...piArgs];
}

/**
 * Workspaces whose local package build scripts sync may run, recorded under the Po home. A
 * workspace is trusted when a person runs `po sync` in it; the Po home itself is always trusted.
 */
export function trustedWorkspacesPath(globalRoot: string): string {
  return cliHost.path.join(globalRoot, TRUSTED_WORKSPACES_FILE);
}

/** The recorded trusted workspace roots, or undefined when none were ever recorded. */
export async function readTrustedWorkspaces(globalRoot: string): Promise<Set<string> | undefined> {
  let text: string;
  try {
    text = getOrThrow(await cliHost.files().readTextFile(trustedWorkspacesPath(globalRoot), BACKGROUND_CONTEXT));
  } catch {
    return undefined;
  }
  try {
    const parsed = JSON.parse(text) as { roots?: unknown };
    return new Set(
      Array.isArray(parsed.roots) ? parsed.roots.filter((root): root is string => typeof root === 'string') : [],
    );
  } catch {
    // An unreadable record trusts nothing; it is never treated as missing, which would re-import.
    return new Set();
  }
}

export async function writeTrustedWorkspaces(globalRoot: string, roots: Iterable<string>): Promise<void> {
  const file = trustedWorkspacesPath(globalRoot);
  await writeFileAtomic(
    cliHost.files(cliHost.path.dirname(file)),
    file,
    `${JSON.stringify({ roots: [...new Set(roots)].sort() }, null, 2)}\n`,
    BACKGROUND_CONTEXT,
    cliHost.path,
  );
}
