import { resolveVoiceConfig } from '@agimon-ai/po-config/config';
import { readHarnessState } from '@agimon-ai/po-config/harnessState';
import { loadHarnessStateAsync } from '@agimon-ai/po-config/harnessStore';
import type { IPoConfigLoader, ResolvedVoiceConfig } from '@agimon-ai/po-config/types';
import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

export type SessionControllerPath = Pick<Path.Path, 'join' | 'resolve'>;
export type SessionControllerHarnessOptions =
  | {
      readonly fs?: FileSystem;
      readonly path: Pick<
        Path.Path,
        'basename' | 'dirname' | 'isAbsolute' | 'join' | 'normalize' | 'relative' | 'resolve' | 'sep'
      >;
      readonly environment?: Readonly<Record<string, string | undefined>>;
      readonly pid?: number;
      readonly temporaryDirectory?: string;
    }
  | undefined;

export const defaultSpoolDirectory = (
  environment: Readonly<Record<string, string | undefined>>,
  path?: SessionControllerPath,
) =>
  path && (environment.HOME || environment.PI_CODING_AGENT_DIR)
    ? path.join(piAgentDirectory(environment, environment.HOME ?? '', path), 'po-voice', 'spool')
    : '';

export async function terminalConfig(
  configs: IPoConfigLoader,
  cwd?: string,
  harnessOptions?: SessionControllerHarnessOptions,
): Promise<ResolvedVoiceConfig> {
  const loaded = configs.load(cwd ?? '').voice;
  if (!loaded) throw new Error('Voice is not configured in the Pi agent configuration.');
  if (!harnessOptions) return resolveVoiceConfig(loaded);
  const env = harnessOptions.environment ?? {};
  const harnessState =
    harnessOptions.fs !== undefined
      ? (
          await loadHarnessStateAsync(harnessOptions.fs, env, BACKGROUND_CONTEXT, undefined, harnessOptions.path, {
            ...(harnessOptions.pid === undefined ? {} : { pid: harnessOptions.pid }),
            ...(harnessOptions.temporaryDirectory === undefined
              ? {}
              : { temporaryDirectory: harnessOptions.temporaryDirectory }),
          })
        ).state
      : readHarnessState(env, undefined, harnessOptions.path);
  return resolveVoiceConfig(loaded, harnessState.profileVoice);
}
