/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'tools',
  labelKey: 'runner.guides.runner',
  label: 'Runner',
  guides: [
    {
      id: 'about',
      questionKey: 'runner.guides.whatDoesRunnerDo',
      question: 'What does Runner do?',
      order: 0,
      answerKey: 'runner.help.about.answer',
      answer:
        'Runner executes shell commands for Po and saves their full output logs.\nLong builds, tests, or dev servers can keep running in the background while Po continues other work.',
      keywords: ['shell', 'terminal', 'command', 'background', 'build', 'docker'],
    },
    {
      id: 'use',
      questionKey: 'runner.guides.howDoICheckOrStopACommand',
      question: 'How do I check or stop a command?',
      order: 1,
      answerKey: 'runner.help.use.answer',
      answer:
        "Open Runners in Activity to watch live output, inspect finished logs, or stop a running command.\nYou can also ask Po in chat to check a runner's status, read its log, or cancel it.",
      keywords: ['logs', 'cancel', 'stop', 'process', 'output', 'status'],
    },
  ],
} as const;
