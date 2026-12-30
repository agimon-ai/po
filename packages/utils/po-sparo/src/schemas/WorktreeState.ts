import { z } from 'zod';

import { STATE_VERSION } from '../constants/index.js';
import { ConeFolder } from './SparseProfile.js';

/** Per-checkout state stored in `<worktree git dir>/sparo/state.json`. */
export const WorktreeState = z
  .object({
    version: z.literal(STATE_VERSION),
    profile: z.string().min(1),
    full: z.boolean(),
    coneFolders: z.array(ConeFolder),
    /** Folders added with `sparo expand`, kept across `sparo reapply`. */
    extraFolders: z.array(ConeFolder),
    base: z.string().min(1),
    createdAt: z.string().min(1),
  })
  .describe('Sparo worktree state');

export type WorktreeStateType = z.infer<typeof WorktreeState>;
