import {
  ComponentRendererService,
  createDefaultBundlerService,
  getAppDesignSystemConfig,
  resetStyleSystemConfigCache,
  getBundlerService,
  type BaseBundlerService,
  type DesignSystemConfig,
  type StyleSystemHost,
} from '@agimon-ai/po-style-system-tooling';

import type { DesignCheckFileSystem } from '../designCheck/type';
import { StoryPreviewService as Preview } from '../storyPreview';
import { StyleSystemCatalogService } from '../styleSystemCatalog';
import type { StoryPreviewFiles, StoryPreviewServiceDependencies } from './type';

function requireStoryPreviewFiles(dependencies: Partial<StoryPreviewServiceDependencies>): StoryPreviewFiles {
  const files = dependencies.files ?? (dependencies.host?.fs as StoryPreviewFiles | undefined);
  if (files === undefined) {
    throw new Error('StoryPreviewService requires an injected StoryPreviewFiles or StyleSystemHost.');
  }
  return files;
}

function createDefaultDependencies(
  dependencies: Partial<StoryPreviewServiceDependencies>,
  files: StoryPreviewFiles,
): StoryPreviewServiceDependencies {
  const host: StyleSystemHost | undefined = dependencies.host;
  return {
    files,
    ...(host ? { host } : {}),
    loadConfig: dependencies.loadConfig ?? getAppDesignSystemConfig,
    invalidateConfig: dependencies.invalidateConfig ?? resetStyleSystemConfigCache,
    createBundler:
      dependencies.createBundler ??
      ((config: DesignSystemConfig): BaseBundlerService =>
        // Native projects name `vite-react-native`, which aliases react-native-web; the default cannot parse react-native.
        config.bundler === undefined ? createDefaultBundlerService() : getBundlerService(config.bundler)),
    createRenderer:
      dependencies.createRenderer ??
      ((config, appPath, temporaryDirectory) =>
        new ComponentRendererService(config, appPath, { temporaryDirectory, ...(host ? { host } : {}) })),
    rendererTemporaryRoot:
      dependencies.rendererTemporaryRoot ??
      (() => {
        if (host === undefined) {
          throw new Error('StoryPreviewService requires an injected StyleSystemHost.');
        }
        return host.path.join(host.os.tmpdir(), 'style-system');
      }),
    createHandle: dependencies.createHandle ?? (() => crypto.randomUUID()),
  };
}

/** Standalone public entrypoint. Callers inject their filesystem or StyleSystemHost. */
export class StoryPreviewService extends Preview {
  constructor(
    workspaceRoot: string,
    dependencies: Partial<StoryPreviewServiceDependencies> = {},
    temporaryDirectory?: string,
  ) {
    const files = requireStoryPreviewFiles(dependencies);
    const host = dependencies.host;
    const catalogFiles = (host?.fs ?? files) as unknown as DesignCheckFileSystem;
    super(
      workspaceRoot,
      createDefaultDependencies(dependencies, files),
      new StyleSystemCatalogService(workspaceRoot, catalogFiles, undefined, host ? { host } : undefined),
      temporaryDirectory,
    );
  }
}
