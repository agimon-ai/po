export const AGENT_DIAGNOSTIC_SKILL = {
  name: 'help-how-to-log',
  description:
    'Debug a Po agent using session-scoped failure and usage evidence. Distinguish missing telemetry from a healthy run, diagnose expensive or failed tools, and investigate deeper traces without exposing secrets or changing the sink.',
} as const;
