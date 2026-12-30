import type { IPoConfigLoader, ResolvedVoiceConfig } from '@agimon-ai/po-config/types';
import type { FileSystem } from '@agimon-ai/po-core/platform';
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
  _environment: Readonly<Record<string, string | undefined>>,
  _path?: SessionControllerPath,
): string => '';

export async function terminalConfig(
  _configs: IPoConfigLoader,
  _cwd?: string,
  _harnessOptions?: SessionControllerHarnessOptions,
): Promise<ResolvedVoiceConfig> {
  throw new Error('Voice requires injected session configuration.');
}
