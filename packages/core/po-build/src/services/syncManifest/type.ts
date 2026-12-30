import type { ExtensionGraph } from '../../types/extensionGraph';
import type { BuildTarget } from '../resolveTarget/type';
import type { ServerContractNames } from '../serverContracts/type';
import type { WebMetadata } from '../webMetadata/type';

/** Everything deriving a manifest needs, so nothing has to rescan. */
export interface ManifestSync {
  readonly packageDir: string;
  /** The manifest as read, which the sync returns a copy of. */
  readonly manifest: Record<string, unknown>;
  readonly graph: ExtensionGraph;
  /** Hosts this package contributes to, as the generator resolved them. */
  readonly targets: readonly BuildTarget[];
  readonly pluginId: string;
  readonly webMetadata?: WebMetadata;
  readonly nativeMetadata?: WebMetadata;
  /** Contracts and optional migration namespaces read back from independent built entries. */
  readonly serverContracts?: ServerContractNames;
}
