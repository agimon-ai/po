export interface LockfileDependency {
  specifier: string;
  version: string;
}

export interface LockfileImporter {
  dependencies?: Record<string, LockfileDependency>;
  devDependencies?: Record<string, LockfileDependency>;
  optionalDependencies?: Record<string, LockfileDependency>;
  [field: string]: unknown;
}

export interface LockfileSnapshot {
  dependencies?: Record<string, string>;
  optionalDependencies?: Record<string, string>;
  [field: string]: unknown;
}

/** The parts of a pnpm v9 lockfile the pruner reads; every other top-level key is copied through. */
export interface PnpmLockfile {
  lockfileVersion: string;
  importers: Record<string, LockfileImporter>;
  packages?: Record<string, unknown>;
  snapshots?: Record<string, LockfileSnapshot>;
  [field: string]: unknown;
}
