/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'work',
  labelKey: 'intelligence.guides.objectives',
  label: 'Objectives',
  guides: [
    {
      id: 'about',
      questionKey: 'intelligence.guides.whatAreObjectives',
      question: 'What are objectives?',
      order: 0,
      answerKey: 'intelligence.help.about.answer',
      answer:
        'An objective is a number your assistants work toward, such as ten calls a day. It belongs to the organization, a workspace or a position, so it stays when the assistant changes.\nOnly results with proof or a confirmation move the number. A missing number shows as unknown, never as zero.',
      keywords: ['objective', 'target', 'result', 'proof', 'position'],
    },
    {
      id: 'setup',
      questionKey: 'intelligence.guides.howDoISetUpObjectives',
      question: 'How do I set up objectives?',
      order: 1,
      answerKey: 'intelligence.help.setup.answer',
      answer:
        'Turn on Help mode and ask Po to set up objectives for your org chart. Say what to count, the target and the proof you want.\nPo shows the exact objectives and rules. Nothing is saved until you approve.',
      keywords: ['setup', 'help mode', 'rules', 'org chart', 'approve'],
    },
    {
      id: 'decide',
      questionKey: 'intelligence.guides.whichDecisionsReachMe',
      question: 'Which decisions reach me?',
      order: 2,
      answerKey: 'intelligence.help.decide.answer',
      answer:
        'Your rules say which position may change an objective. Anything outside those rules waits for you in Objectives on Home, on the web and your phone.\nNo answer never counts as approval. If something changes before you answer, you get a new item to review.',
      keywords: ['decision', 'approve', 'decline', 'rules', 'phone'],
    },
  ],
} as const;
