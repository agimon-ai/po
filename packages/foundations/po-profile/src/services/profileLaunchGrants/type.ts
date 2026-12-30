import type { ProfileManagementCatalog } from '@agimon-ai/po-config/profiles';
import type { FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';

export interface ProfileLaunchGrantsOptions {
  /** Reads the profile management catalog (including owner-written launchGrants) for a working directory. */
  readonly loadCatalog?: (cwd: string) => Promise<ProfileManagementCatalog>;
  /** Filesystem used when loadCatalog is not supplied. */
  readonly fs?: FileSystem;
  /** Required for filesystem-backed reads. */
  readonly path?: Path.Path;
  /** Admitted home directory used when loadCatalog is not supplied. */
  readonly homeDirectory?: string;
  /** Admitted environment used when loadCatalog is not supplied. */
  readonly environment?: Readonly<Record<string, string | undefined>>;
  /** Optional abort signal bound to the host lifetime. */
  readonly signal?: AbortSignal;
  /** Clock override for deterministic tests. Defaults to Date.now. */
  readonly now?: () => number;
  /** Default token lifetime in milliseconds. Defaults to 60_000. */
  readonly defaultTtlMs?: number;
  /** Maximum allowed token lifetime in milliseconds. Defaults to 300_000. */
  readonly maxTtlMs?: number;
}
