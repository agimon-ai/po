import { Schema } from 'effect';

import { STATE_VERSION } from '../constants/index.js';
import { ConeFolder } from './SparseProfile.js';

/** Per-checkout state stored in `<worktree git dir>/sparo/state.json`. */
export const WorktreeState = Schema.Struct({
  version: Schema.Literal(STATE_VERSION),
  profile: Schema.String.check(Schema.isMinLength(1)),
  full: Schema.Boolean,
  coneFolders: Schema.mutable(Schema.Array(ConeFolder)),
  /** Folders added with `sparo expand`, kept across `sparo reapply`. */
  extraFolders: Schema.mutable(Schema.Array(ConeFolder)),
  base: Schema.String.check(Schema.isMinLength(1)),
  createdAt: Schema.String.check(Schema.isMinLength(1)),
}).annotate({ description: 'Sparo worktree state' });

export type WorktreeStateType = typeof WorktreeState.Type;
