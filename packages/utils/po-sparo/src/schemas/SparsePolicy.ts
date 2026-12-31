import { Schema } from 'effect';

import { ConeFolder } from './SparseProfile.js';

export const ProfileName = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u, { message: 'Invalid sparse profile name' }),
);

/** One repository-relative file pattern, with one or more identical {profile} substitutions. */
export const SparsePolicy = Schema.Struct({
  profilePattern: Schema.String.check(
    Schema.makeFilter(
      (pattern) => pattern.includes('{profile}') && Schema.is(ConeFolder)(pattern.replaceAll('{profile}', 'profile')),
      { message: 'profilePattern must be a safe repository-relative path containing {profile}' },
    ),
  ),
  baseFolders: Schema.mutable(Schema.Array(ConeFolder)),
  excludeFolders: Schema.mutable(Schema.Array(ConeFolder)),
}).check(
  Schema.makeFilter(
    (policy) =>
      !policy.baseFolders.some((base) =>
        policy.excludeFolders.some(
          (excluded) => base === excluded || base.startsWith(`${excluded}/`) || excluded.startsWith(`${base}/`),
        ),
      ),
    { message: 'Base folders must not overlap excluded folders' },
  ),
);

export type SparsePolicyType = typeof SparsePolicy.Type;
