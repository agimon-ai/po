import { readPoConfig, readPoConfigLenient } from '@agimon-ai/po-config/config';
import { loadDomainsAsync } from '@agimon-ai/po-config/domains';
import { readPresetsConfig, readPresetsConfigLenient } from '@agimon-ai/po-config/presets';
import { loadProfilesAsync } from '@agimon-ai/po-config/profiles';
import type { ConfigDiagnostic } from '@agimon-ai/po-config/types';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';

import { cliHost } from '../../../bin/hostBootstrap';

export interface ConfigProblemsReport {
  readonly diagnostics: ConfigDiagnostic[];
  readonly sections: {
    readonly 'config.yaml': string[];
    readonly 'presets.yaml': string[];
    readonly 'domains.yaml': string[];
    readonly 'profiles.yaml': string[];
  };
  readonly problems: string[];
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

async function checkAsync(run: () => Promise<unknown>): Promise<string[]> {
  try {
    await run();
    return [];
  } catch (error) {
    return [messageOf(error)];
  }
}

/** Formats one config diagnostic concisely without duplicating the key path when the message already names it. */
export function formatConfigDiagnostic(entry: ConfigDiagnostic): string {
  if (entry.path === '<root>' || entry.message.includes(entry.path)) {
    return `${entry.filePath}: ${entry.message}`;
  }
  return `${entry.filePath}: ${entry.path} (${entry.message})`;
}

/** Gathers every config problem across `config.yaml`, `presets.yaml`, `domains.yaml`, and `profiles.yaml` over the host's FileSystem DI boundary. */
export async function collectConfigProblemsAsync(
  repoRoot: string,
  homeDirectory: string,
  environment: Record<string, string | undefined> = process.env,
): Promise<ConfigProblemsReport> {
  const fs = cliHost.files(repoRoot);
  const options = { homeDirectory, environment, path: cliHost.path };
  const diagnostics: ConfigDiagnostic[] = [];
  const configSection: string[] = [];
  try {
    const lenient = await readPoConfigLenient(fs, repoRoot, BACKGROUND_CONTEXT, options);
    diagnostics.push(...lenient.diagnostics);
    for (const diagnostic of lenient.diagnostics) {
      configSection.push(formatConfigDiagnostic(diagnostic));
    }
    if (lenient.diagnostics.length === 0) {
      configSection.push(...(await checkAsync(() => readPoConfig(fs, repoRoot, BACKGROUND_CONTEXT, options))));
    }
  } catch (error) {
    configSection.push(messageOf(error));
  }

  const presetsSection: string[] = [];
  try {
    const lenientPresets = await readPresetsConfigLenient(fs, repoRoot, BACKGROUND_CONTEXT, options);
    diagnostics.push(...lenientPresets.diagnostics);
    for (const diagnostic of lenientPresets.diagnostics) {
      presetsSection.push(formatConfigDiagnostic(diagnostic));
    }
    if (lenientPresets.diagnostics.length === 0) {
      presetsSection.push(...(await checkAsync(() => readPresetsConfig(fs, repoRoot, BACKGROUND_CONTEXT, options))));
    }
  } catch (error) {
    presetsSection.push(messageOf(error));
  }

  const notConfig = (problems: string[]) =>
    problems.filter((problem) => !configSection.some((entry) => entry === problem || entry.endsWith(`: ${problem}`)));
  const domainsSection = notConfig(
    await checkAsync(() =>
      loadDomainsAsync(fs, repoRoot, BACKGROUND_CONTEXT, homeDirectory, environment, undefined, cliHost.path),
    ),
  );
  const profilesSection = notConfig(
    await checkAsync(() =>
      loadProfilesAsync(fs, repoRoot, BACKGROUND_CONTEXT, homeDirectory, environment, cliHost.path),
    ),
  );

  const sections = {
    'config.yaml': configSection,
    'presets.yaml': presetsSection,
    'domains.yaml': domainsSection,
    'profiles.yaml': profilesSection,
  };
  return {
    diagnostics,
    sections,
    problems: [...configSection, ...presetsSection, ...domainsSection, ...profilesSection],
  };
}
