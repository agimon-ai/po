import { Schema } from 'effect';

/** Repo-relative POSIX folder: no leading slash, no `.`/`..` segments, no trailing slash. */
export const ConeFolder = Schema.String.check(
  Schema.isPattern(/^[A-Za-z0-9_.@/-]+$/u, { message: 'Folder must use portable path characters' }),
)
  .check(Schema.makeFilter((folder) => !folder.split('/').includes('.git'), { message: 'Folder must not name .git' }))
  .check(Schema.isMinLength(1, { message: 'Folder must not be empty' }))
  .check(
    Schema.makeFilter((folder) => !folder.startsWith('/') && !folder.endsWith('/'), {
      message: 'Folder must be repo-relative without slashes at the ends',
    }),
  )
  .check(
    Schema.makeFilter((folder) => folder.split('/').every((part) => part !== '' && part !== '.' && part !== '..'), {
      message: 'Folder must not contain empty, . or .. segments',
    }),
  )
  .annotate({ description: 'Repository-relative cone folder' });

/** Sparse profile file format shared with the CI profiles (sparo 1.9.3 `includeFolders`). */
export const SparseProfile = Schema.Struct({
  includeFolders: Schema.mutable(Schema.Array(ConeFolder)).annotate({ description: 'Folders added to the cone' }),
}).annotate({ description: 'Sparse checkout profile' });

export type SparseProfileType = typeof SparseProfile.Type;
