export const STATE_CUSTOM_TYPE = 'po-autocompact-state';
export const CHECKPOINT_MESSAGE_TYPE = 'po-autocompact-checkpoint';
export const CONTEXT_MESSAGE_TYPE = 'po-autocompact-context';
export const RESUME_MESSAGE_TYPE = 'po-autocompact-resume';
export const RUNTIME_STATE_MESSAGE_TYPE = 'po-autocompact-runtime-state';
export const STATE_VERSION = 2;
/** Retrying a malformed checkpoint costs a full summarization call per turn, so a pass that
 *  keeps failing is abandoned instead of retried for the rest of the session. */
export const MAX_INVALID_CHECKPOINT_ATTEMPTS = 3;

export const ASSISTANT_IDLE_COMPACTION = { minutes: 3, minTokens: 40_000, minGrowthTokens: 20_000 } as const;

export const COMPACTION_THRESHOLDS = {
  1: { ratio: 0.5, capTokens: 200_000 },
  2: { ratio: 0.75, capTokens: 500_000 },
  3: { ratio: 0.95, capTokens: 800_000 },
} as const;

export const CHECKPOINT_HEADINGS = [
  '## Goal',
  '## Constraints & Preferences',
  '## Progress',
  '### Done',
  '### In Progress',
  '### Blocked',
  '## Key Decisions',
  '## Next Steps',
  '## Critical Context',
] as const;

export const ANCHOR_CUSTOM_TYPE = 'po-autocompact-anchor';
export const MAX_ACTIVE_ANCHORS = 8;
export const MAX_ANCHOR_EXCERPT_TOKENS = 512;
export const MAX_ANCHOR_TOKENS = 2048;

export const MAX_COMPACT_PROMPT_LENGTH = 4096;
export const MAX_COMPACT_IDS = 1000;
export const MAX_ENTRY_ID_BATCH = 100;
export const CANONICAL_ENTRY_ID_PATTERN = /^[1-9]\d{0,14}(?::[1-9]\d{0,3})?$/u;

/** Advisory reminders are independent of automatic checkpoint and compaction passes. */
export const CONTEXT_FILL_REMINDER_MILESTONES = [30, 40, 50, 60, 70, 80, 90] as const;
export const CONTEXT_FILL_RESOURCE_NAME = 'po-autocompact-context-fill';
