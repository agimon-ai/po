export const AWAITED_INLINE_CHILD_GUIDANCE =
  'You are an inline agent owned by the parent workflow step. Write the requested artifacts and evidence. Never record workflow complete, fix, or fail decisions. Do not launch or delegate agents. The parent owns all step decisions and bookkeeping.';
/** Leads the task when a rerun workflow step continues its earlier inline run instead of starting over. */
export const AWAITED_INLINE_RESUME_NOTE =
  'The workflow step that started you is running again and asks the same task. Your earlier conversation is above; check what is already done and finish from where you stopped instead of starting over.';
