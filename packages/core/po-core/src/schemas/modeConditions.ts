// Shared `when` conditions for mode-gated tools and code-mode namespaces, shaped like PO_HELP_WHEN.
export const PO_PLAN_WHEN = {
  state: { mode: 'plan' },
  attribution: { kind: 'mode', name: 'plan' },
} as const;

export const PO_GOAL_WHEN = {
  state: { mode: 'goal' },
  attribution: { kind: 'mode', name: 'goal' },
} as const;

export const PO_VOICE_WHEN = {
  state: { mode: 'voice-auto' },
  attribution: { kind: 'mode', name: 'voice-auto' },
} as const;

export const PO_COMPUTER_USE_WHEN = {
  state: { mode: 'computer-use' },
  attribution: { kind: 'mode', name: 'computer-use' },
} as const;
