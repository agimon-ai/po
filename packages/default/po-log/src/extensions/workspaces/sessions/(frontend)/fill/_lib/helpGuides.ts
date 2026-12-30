/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'access',
  labelKey: 'log.guides.logs',
  label: 'Logs',
  guides: [
    {
      id: 'about',
      questionKey: 'log.guides.whatCanLogsTellMe',
      question: 'What can logs tell me?',
      order: 0,
      answerKey: 'log.help.about.answer',
      answer:
        'Logs record token usage, tool calls, timing, and errors for your session so you can see what ran and what failed.\nOpen Settings > Metrics for host-wide usage and issues, or run /log-metrics for telemetry export status and past-day session-key usage.\nSession filters match by a 32-bit session key hash, so rare collisions across sessions can appear together. Cross-session history requires scope: history with explicit ISO start and end times, and older entries may be incomplete if logging was off.',
      keywords: ['metrics', 'telemetry', 'tokens', 'usage', 'errors', 'history', 'log-metrics'],
    },
    {
      id: 'use',
      questionKey: 'log.guides.howDoIInvestigateASessionProblem',
      question: 'How do I investigate a session problem?',
      order: 1,
      answerKey: 'log.help.use.answer',
      answer:
        "1. Turn on Help mode with /po-help or the mode menu.\n2. Run /log-metrics to check telemetry export status, or open Settings > Metrics to inspect host-wide usage and issues.\n3. Ask Po to inspect this session's logs for failed tools, slow steps, or token usage (or pass scope: history with ISO start/end bounds for earlier runs).\nIf logging was off during an earlier run, older entries may be incomplete and zero captured records does not establish a healthy run.",
      keywords: ['diagnostics', 'errors', 'debug', 'troubleshoot', 'failed', 'metrics'],
    },
  ],
} as const;
