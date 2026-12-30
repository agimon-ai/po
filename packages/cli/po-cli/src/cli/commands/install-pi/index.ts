import { globalPoConfigDirectory, globalPoConfigPath, readPoConfig } from '@agimon-ai/po-config/config';
import { writePoConfigValuesAsync } from '@agimon-ai/po-config/configWriter';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-core/platform';
import { DefaultPackageManager, SettingsManager } from '@earendil-works/pi-coding-agent';

import { cliHost } from '../../../bin/hostBootstrap';
import { ensureProviderPackages } from '../../../composition/providerPackages';
import { cliText } from '../../locale';
import { wantsHelp } from '../../router';
import { parseInstallArgs } from '../../setupProgram';
import { installPiHelp } from './help';

// Same prefixes Pi's isLocalPath treats as remote; everything else is a local path.
const REMOTE_SOURCE = /^(npm|git|github|https?|ssh|builtin):/u;

export interface InstallPiOutput {
  write(chunk: string): void;
}

/**
 * Installs Pi provider packages into Po's agent directory and lists them under
 * `providers.packages` in the host config. The provider loader never installs, so this
 * is the only step that may touch the network.
 */
export async function runInstallPi(
  args: string[],
  environment: Record<string, string | undefined> = cliHost.runtime.environment ?? {},
  currentDirectory = process.cwd(),
  output: InstallPiOutput = process.stdout,
  errors: InstallPiOutput = process.stderr,
  parsed?: string[],
): Promise<number> {
  const sources = (parsed ?? (args.length < 2 || wantsHelp(args) ? args.slice(1) : parseInstallArgs(args))).filter(
    (source) => source.trim() !== '',
  );
  if (sources.length === 0 || wantsHelp(sources)) {
    output.write(installPiHelp());
    return sources.length === 0 ? 1 : 0;
  }
  const homeDirectory = environment.HOME ?? cliHost.homeDirectory;
  const agentDir = cliHost.path.join(poHomeDirectory(homeDirectory, environment, cliHost.path), 'agent');
  const files = cliHost.files(homeDirectory);
  const manager = new DefaultPackageManager({
    cwd: homeDirectory,
    agentDir,
    settingsManager: SettingsManager.inMemory(),
  });
  const { providers } = await readPoConfig(
    files,
    globalPoConfigDirectory(homeDirectory, environment, cliHost.path),
    BACKGROUND_CONTEXT,
    { path: cliHost.path, homeDirectory, environment },
  );
  const configured = [...(providers?.packages ?? [])];
  const added: string[] = [];
  let failed = 0;
  for (const raw of sources) {
    const trimmed = raw.trim();
    // The loader resolves relative entries against ~/.po/agent, so local paths are saved absolute.
    const source = REMOTE_SOURCE.test(trimmed)
      ? trimmed
      : cliHost.path.resolve(currentDirectory, trimmed.replace(/^~(?=$|\/)/u, homeDirectory));
    try {
      await manager.install(source);
    } catch (error) {
      failed += 1;
      errors.write(
        cliText('cli.installPi.failed', 'install-pi: {value1}: {value2}\n', {
          value1: source,
          value2: error instanceof Error ? error.message : String(error),
        }),
      );
      continue;
    }
    if (configured.includes(source)) {
      output.write(
        cliText('cli.installPi.alreadyListed', 'installed {value1} (already in providers.packages)\n', {
          value1: source,
        }),
      );
      continue;
    }
    configured.push(source);
    added.push(source);
    output.write(cliText('cli.installPi.installed', 'installed {value1}\n', { value1: source }));
  }
  // npm prunes links it did not make, so every listed provider gets its peers linked again.
  const linking = await ensureProviderPackages({ agentDir, cwd: homeDirectory, sources: configured });
  for (const { source, reason } of linking.failed) {
    failed += 1;
    errors.write(
      cliText('cli.installPi.failed', 'install-pi: {value1}: {value2}\n', { value1: source, value2: reason }),
    );
  }
  if (added.length > 0) {
    await writePoConfigValuesAsync(
      files,
      globalPoConfigPath(homeDirectory, environment, cliHost.path),
      [{ keyPath: ['providers', 'packages'], value: configured }],
      BACKGROUND_CONTEXT,
      { path: cliHost.path, scope: 'host' },
    );
    output.write(
      cliText(
        'cli.installPi.saved',
        'added {value1} package(s) to providers.packages in {value2}; restart Po to load them\n',
        {
          value1: String(added.length),
          value2: globalPoConfigPath(homeDirectory, environment, cliHost.path),
        },
      ),
    );
  }
  return failed === 0 ? 0 : 1;
}
