import type { PoInvocationCapabilities } from '@agimon-ai/po-contract/serviceInvocation';

import type { DefinitionReader } from './definitions';
import type { findWorkflowPaths, listWorkflows } from './discovery';
type ReadCall = PoInvocationCapabilities<{ readonly cwd: string; readText(path: string): Promise<string> }>;
export type DefinitionCall = ReadCall & {
  exists(path: string): Promise<boolean>;
  isStored(path: string): boolean;
  onGithubSha(): Promise<void>;
};
export type DiscoveryCall = ReadCall & {
  listDir(path: string): Promise<readonly { name: string; kind: string }[]>;
  warnLibraryFailure?(source: string, reason: string): Promise<void>;
};
export interface Engine {
  readonly toolSchema: ReturnType<typeof import('./toolSchemas').makeToolSchemaReader>;
  reader(call: DefinitionCall): DefinitionReader;
  listWorkflows(
    call: DiscoveryCall,
    directory: string,
    options: Parameters<typeof listWorkflows>[2],
  ): ReturnType<typeof listWorkflows>;
  readonly findWorkflowPaths: typeof findWorkflowPaths;
}
