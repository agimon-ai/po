import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { RealtimeProvider } from '../../types/realtime';
import type { RealtimeRuntimeOptions } from '../realtimeRuntime';

export function defaultRealtimeProvider(
  _context: PoApiContext,
  _fileSystem: FileSystem,
  _hostCrypto?: { readonly timingSafeEqual: NonNullable<RealtimeRuntimeOptions['timingSafeEqual']> },
  _path?: Pick<Path.Path, 'join' | 'resolve'>,
): RealtimeProvider | undefined {
  return undefined;
}
