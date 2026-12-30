import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

import type { PoHelpContribution, PoHelpService } from '../../schemas/helpService';
import type { HelpFetch } from '../../types/help';
import { DefaultHelpActivationService } from '../helpActivation';
import {
  createHelpMutationCoordinator,
  DefaultHelpSkillMaterializer,
  defaultHelpCacheRoot,
  HelpIndexCache,
  type HelpMutationCoordinator,
  type HelpStorageHost,
} from '../helpStorage';
import { DefaultHelpIndexResolver } from '../llmsResolver';

export interface HelpRuntimeOptions {
  fileSystem: FileSystem;
  path: Path.Path;
  coordinator?: HelpMutationCoordinator;
  cacheRoot?: string;
  /** Home used for the default cache root when cacheRoot is absent. */
  homeDirectory?: string;
  /** Host-admitted environment, read for PO_HOME when cacheRoot is absent. */
  environment?: Readonly<Record<string, string | undefined>>;
  fetch?: HelpFetch;
  timeoutMs?: number;
  onBackgroundError?(error: unknown): void;
}

export interface HelpRuntimeComposition {
  activation: DefaultHelpActivationService;
  dispose(): void;
}

function reportAsync(error: unknown): void {
  queueMicrotask(() => {
    throw error instanceof Error ? error : new Error(String(error));
  });
}

export function createHelpRuntime(service: PoHelpService, options: HelpRuntimeOptions): HelpRuntimeComposition {
  const host: HelpStorageHost = {
    fileSystem: options.fileSystem,
    path: options.path,
    coordinator: options.coordinator ?? createHelpMutationCoordinator(),
  };
  const cacheRoot =
    options.cacheRoot ??
    (options.homeDirectory
      ? defaultHelpCacheRoot(options.homeDirectory, options.environment, options.path)
      : (() => {
          throw new Error('createHelpRuntime requires cacheRoot or homeDirectory.');
        })());
  const cache = new HelpIndexCache(cacheRoot, host);
  const activation = new DefaultHelpActivationService({
    resolver: new DefaultHelpIndexResolver({
      cache,
      fileSystem: options.fileSystem,
      path: options.path,
      fetch: options.fetch,
      timeoutMs: options.timeoutMs,
    }),
    materializer: new DefaultHelpSkillMaterializer(cacheRoot, host),
    publisher: { publish: (snapshot) => service.publish(snapshot) },
    onBackgroundError(error) {
      if (options.onBackgroundError) options.onBackgroundError(error);
      else reportAsync(error);
    },
  });
  const synchronize = (contributions: readonly PoHelpContribution[]): void => {
    activation.replaceContributions(contributions);
  };
  const unsubscribe = service.subscribeContributions(synchronize);
  // The standalone API must both mount and withdraw synchronously. Do not leak
  // the subscriber if a host service retires between registration and its initial read.
  try {
    synchronize(service.listContributions());
  } catch (error) {
    unsubscribe();
    throw error instanceof Error ? error : new Error(String(error), { cause: error });
  }
  let disposed = false;
  return {
    activation,
    dispose() {
      if (disposed) return;
      disposed = true;
      try {
        unsubscribe();
      } finally {
        activation.dispose();
      }
    },
  };
}
