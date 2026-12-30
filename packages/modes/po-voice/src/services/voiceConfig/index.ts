import { mergePoConfigs, parsePoConfig } from '@agimon-ai/po-config/config';
import { type PoConfig, type IPoConfigLoader } from '@agimon-ai/po-config/types';
import { piAgentDirectory, poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import type { Path } from 'effect';

export interface VoiceConfigFileSystem {
  existsSync(filePath: string): boolean;
  readFileSync(filePath: string, encoding: 'utf8'): string;
}

export type VoiceConfigPath = Pick<Path.Path, 'dirname' | 'isAbsolute' | 'join' | 'resolve'>;

export interface VoiceConfigRuntime {
  readonly fs: VoiceConfigFileSystem;
  readonly path: VoiceConfigPath;
}

function requireRuntime(runtime: VoiceConfigRuntime | undefined): VoiceConfigRuntime {
  if (!runtime) throw new Error('Voice configuration requires a host fs/path runtime.');
  return runtime;
}

function readVoiceConfig(filePath: string, runtime: VoiceConfigRuntime): PoConfig {
  if (!runtime.fs.existsSync(filePath)) return { projectTrust: 'ask' };
  return parsePoConfig(runtime.fs.readFileSync(filePath, 'utf8'), filePath);
}

function checkoutRoot(start: string, poHome: string, runtime: VoiceConfigRuntime): string {
  const { fs, path } = runtime;
  let directory = path.resolve(start);
  while (true) {
    if (
      fs.existsSync(path.join(directory, '.git')) ||
      (path.resolve(directory, '.po') !== path.resolve(poHome) && fs.existsSync(path.join(directory, '.po'))) ||
      fs.existsSync(path.join(directory, '.pi', 'settings.json'))
    )
      return directory;
    const parent = path.dirname(directory);
    if (parent === directory) return path.resolve(start);
    directory = parent;
  }
}

function voiceAgentConfigPath(
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>>,
  path: VoiceConfigPath,
): string {
  return path.join(piAgentDirectory(environment, homeDirectory, path), 'po-voice', 'config.yaml');
}

function readGlobalVoiceConfig(
  poConfig: PoConfig,
  homeDirectory: string,
  environment: Readonly<Record<string, string | undefined>>,
  runtime: VoiceConfigRuntime,
): PoConfig {
  if (poConfig.voice) return poConfig;
  const packageConfig = readVoiceConfig(voiceAgentConfigPath(homeDirectory, environment, runtime.path), runtime);
  return packageConfig.voice ? mergePoConfigs(poConfig, packageConfig) : poConfig;
}

/** Standalone Pi callers provide synchronous snapshots for their admitted roots. */
export interface PiVoiceSettings {
  host(): PoConfig;
  workspace(root: string): PoConfig | undefined;
}

export class PiVoiceConfigService implements IPoConfigLoader {
  public constructor(
    private readonly environment: Readonly<Record<string, string | undefined>> = {},
    private readonly settings?: PiVoiceSettings,
    private readonly runtime?: VoiceConfigRuntime,
  ) {}

  load(repoRoot: string, homeDirectory = this.environment.HOME): PoConfig {
    if (!homeDirectory) throw new Error('Voice configuration requires an admitted home directory.');
    const runtime = requireRuntime(this.runtime);
    if (!runtime.path.isAbsolute(homeDirectory))
      throw new Error('Voice configuration requires an admitted home directory.');
    const globalConfig = readGlobalVoiceConfig(
      this.settings?.host() ?? { projectTrust: 'ask' },
      homeDirectory,
      this.environment,
      runtime,
    );
    const trusted = this.environment.PI_PROJECT_TRUST === 'trusted';
    if (!trusted || !runtime.path.isAbsolute(repoRoot)) return globalConfig;

    const projectConfig = this.settings?.workspace(
      checkoutRoot(repoRoot, poHomeDirectory(homeDirectory, this.environment, runtime.path), runtime),
    );
    if (!projectConfig || projectConfig.projectTrust === 'never') return globalConfig;
    return mergePoConfigs(globalConfig, projectConfig);
  }
}
