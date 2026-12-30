import { z } from 'zod';

/** Repo-relative POSIX folder: no leading slash, no `.`/`..` segments, no trailing slash. */
export const ConeFolder = z
  .string()
  .regex(/^[A-Za-z0-9_.@/-]+$/u, 'Folder must use portable path characters')
  .refine((folder) => !folder.split('/').includes('.git'), 'Folder must not name .git')
  .min(1, 'Folder must not be empty')
  .refine(
    (folder) => !folder.startsWith('/') && !folder.endsWith('/'),
    'Folder must be repo-relative without slashes at the ends',
  )
  .refine(
    (folder) => folder.split('/').every((part) => part !== '' && part !== '.' && part !== '..'),
    'Folder must not contain empty, . or .. segments',
  )
  .describe('Repository-relative cone folder');

/** Sparse profile file format shared with the CI profiles (sparo 1.9.3 `includeFolders`). */
export const SparseProfile = z
  .object({
    includeFolders: z.array(ConeFolder).describe('Folders added to the cone'),
  })
  .describe('Sparse checkout profile');

export type SparseProfileType = z.infer<typeof SparseProfile>;
