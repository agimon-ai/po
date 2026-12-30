/**
 * The custom plan mode limits, for pages that check a draft before sending it. po-config's
 * `PO_PLANNING_MODE_LIMITS` is the authority and the server enforces it; a test keeps these equal.
 */
export const PLAN_MODE_LIMITS = {
  idPattern: /^[a-z][a-z0-9-]{0,31}$/,
  reservedIds: ['normal'] as readonly string[],
  label: 48,
  description: 240,
  /** UTF-8 bytes. */
  brief: 8 * 1024,
  count: 30,
} as const;
