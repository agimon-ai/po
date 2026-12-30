import { z } from 'zod';

import { ConeFolder } from './SparseProfile.js';

export const ProfileName = z.string().regex(/^[A-Za-z0-9][A-Za-z0-9_-]*$/u, 'Invalid sparse profile name');

/** One repository-relative file pattern, with one or more identical {profile} substitutions. */
export const SparsePolicy = z
  .strictObject({
    profilePattern: z
      .string()
      .refine(
        (pattern) =>
          pattern.includes('{profile}') && ConeFolder.safeParse(pattern.replaceAll('{profile}', 'profile')).success,
        'profilePattern must be a safe repository-relative path containing {profile}',
      ),
    baseFolders: z.array(ConeFolder),
    excludeFolders: z.array(ConeFolder),
  })
  .refine(
    (policy) =>
      !policy.baseFolders.some((base) =>
        policy.excludeFolders.some(
          (excluded) => base === excluded || base.startsWith(`${excluded}/`) || excluded.startsWith(`${base}/`),
        ),
      ),
    'Base folders must not overlap excluded folders',
  );

export type SparsePolicyType = z.infer<typeof SparsePolicy>;
