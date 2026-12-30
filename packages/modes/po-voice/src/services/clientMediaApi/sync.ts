import type { PoApiContext } from '@agimon-ai/po-core/packageApi';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { RealtimeProvider } from '../../types/realtime';
import { createRealtimeRuntime, type RealtimeRuntimeOptions } from '../realtimeRuntime';

export function defaultRealtimeProvider(
  context: PoApiContext,
  fileSystem: FileSystem,
  hostCrypto?: { readonly timingSafeEqual: NonNullable<RealtimeRuntimeOptions['timingSafeEqual']> },
  path?: Pick<Path.Path, 'join' | 'resolve'>,
): RealtimeProvider | undefined {
  if (!path) return undefined;
  // Standalone media has no host scope. Use Live defaults, never session settings.
  return createRealtimeRuntime({
    path,
    hostSettings: async () => ({ projectTrust: 'ask' }),
    environment: context.environment,
    homeDirectory: context.homeDirectory,
    fileSystem,
    ...(hostCrypto ? { timingSafeEqual: (left, right) => hostCrypto.timingSafeEqual(left, right) } : {}),
  }).provider;
}
