/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'access',
  labelKey: 'autocompact.guides.compaction',
  label: 'Compaction',
  guides: [
    {
      id: 'about',
      questionKey: 'autocompact.guides.whatDoesCompactionDo',
      question: 'What does compaction do?',
      order: 0,
      answerKey: 'autocompact.help.about.answer',
      answer:
        'Compaction automatically summarizes older messages as a long conversation fills the model context window.\nSummaries run through a model, so they count toward your AI provider usage.',
      keywords: ['context', 'summary', 'memory', 'window', 'long', 'tokens'],
    },
    {
      id: 'use',
      questionKey: 'autocompact.guides.howDoIAdjustCompaction',
      question: 'How do I adjust compaction?',
      order: 1,
      answerKey: 'autocompact.help.use.answer',
      answer:
        'Open Settings > Autocompact to turn compaction on or off, choose the summarization model, or adjust when each pass runs.\nFor per-model token limits, edit modes.autocompact.overrides in ~/.po/config.yaml (host-wide) or .po/config.yaml (one repository).',
      keywords: ['settings', 'tokens', 'config', 'yaml', 'limits', 'autocompact'],
    },
  ],
} as const;
