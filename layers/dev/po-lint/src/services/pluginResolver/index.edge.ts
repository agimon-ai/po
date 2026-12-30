import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { PO_MODULE_LOADER_CONTRACT } from '@agimon-ai/po-core/serverPlugin';
import type { Path } from 'effect';

import type { IPluginResolver, VibeLintConfig, VibeLintPlugin } from '../../types/vibeLint';

/** Node rule plugins have synchronous filesystem access and cannot run on the edge host. */
export class PluginResolver implements IPluginResolver {
  constructor(
    _fs: FileSystem,
    _path: Path.Path,
    _moduleLoader: typeof PO_MODULE_LOADER_CONTRACT.Service,
    _invocation?: typeof PoInvocation.Service,
  ) {}

  async resolve(_pluginNames: string[], _resolveDirs?: string[]): Promise<VibeLintPlugin[]> {
    throw new Error('po-lint is unsupported on the edge host. Use a Node Po server.');
  }

  async resolveConfig(_ref: string, _resolveFrom: string): Promise<{ config: VibeLintConfig; resolvedDir: string }> {
    throw new Error('po-lint is unsupported on the edge host. Use a Node Po server.');
  }
}
