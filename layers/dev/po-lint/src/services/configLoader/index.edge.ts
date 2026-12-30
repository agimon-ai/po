import type { FileSystem } from '@agimon-ai/po-core/platform';

import type { IConfigLoader, IConfigMerger, IPluginResolver, ResolvedConfig } from '../../types/vibeLint';
import type { ConfigLoaderOptions } from './type';

/** Configuration can resolve executable Node plugins. Never report an unchecked edge workspace as clean. */
export class ConfigLoader implements IConfigLoader {
  constructor(
    _fs: FileSystem,
    _pluginResolver: IPluginResolver,
    _configMerger: IConfigMerger,
    _options: ConfigLoaderOptions,
  ) {}
  async load(_filePath: string): Promise<ResolvedConfig> {
    throw new Error('po-lint is unsupported on the edge host. Use a Node Po server.');
  }
  invalidate(_filePath?: string): void {}
}
