import type { ExtensionGraph, ExtensionScope } from '../../types/extensionGraph';
import type { MigrationData, ServerContractNames } from '../serverContracts/type';

export interface ServerGraphModule {
  readonly sha256: string;
  readonly imports: readonly string[];
}

export interface ServerGraphScope {
  readonly provides: readonly string[];
  readonly injects: readonly string[];
  readonly follows: readonly string[];
  readonly hooks: readonly string[];
}

export interface ServerGraphMetadata {
  readonly version: 1;
  readonly packageName: string;
  readonly entry: string;
  readonly modules: Readonly<Record<string, ServerGraphModule>>;
  readonly scopes: Partial<Record<ExtensionScope, ServerGraphScope>>;
  readonly migrationData?: MigrationData;
}

export interface BuildServerGraphOptions {
  readonly packageDir: string;
  readonly packageName: string;
  readonly entry: string;
  readonly graph: ExtensionGraph;
  readonly serverContracts: Pick<ServerContractNames, 'provides' | 'injects' | 'migrationData'>;
}
