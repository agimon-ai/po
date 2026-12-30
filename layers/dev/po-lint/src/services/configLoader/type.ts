import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import type { Path } from 'effect';

export interface ConfigLoaderOptions {
  invocation?: typeof PoInvocation.Service;
  signal?: AbortSignal;
  path: Path.Path;
  workspaceRoot: string;
  homeDirectory: string;
}
