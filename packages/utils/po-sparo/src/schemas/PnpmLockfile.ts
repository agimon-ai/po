import { z } from 'zod';

import type { PnpmLockfile as PnpmLockfileShape } from '../types/index.js';

const Dependency = z.object({ specifier: z.string(), version: z.string() });
const DependencyMap = z.record(z.string(), Dependency);
const VersionMap = z.record(z.string(), z.string());

const Importer = z.looseObject({
  dependencies: DependencyMap.optional(),
  devDependencies: DependencyMap.optional(),
  optionalDependencies: DependencyMap.optional(),
});

const Snapshot = z.looseObject({
  dependencies: VersionMap.optional(),
  optionalDependencies: VersionMap.optional(),
});

/** Validates only what the pruner walks; unknown keys (settings, overrides, patches) pass through. */
export const PnpmLockfile: z.ZodType<PnpmLockfileShape> = z.looseObject({
  lockfileVersion: z.union([z.string(), z.number()]).transform(String),
  importers: z.record(z.string(), Importer),
  packages: z.record(z.string(), z.unknown()).optional(),
  snapshots: z.record(z.string(), Snapshot).optional(),
});
