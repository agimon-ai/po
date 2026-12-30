/**
 * How long sessions with the same inputs share one skill inventory instead of each reading the disk.
 * ponytail: a skill added on disk reaches new sessions within this window, not at once; watch the
 * skill roots if that lag matters.
 */
export const SKILL_INVENTORY_FRESH_MS = 60_000;
