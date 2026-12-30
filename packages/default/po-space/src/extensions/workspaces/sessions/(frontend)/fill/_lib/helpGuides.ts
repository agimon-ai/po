/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'files',
  labelKey: 'space.guides.spaces',
  label: 'Spaces',
  guides: [
    {
      id: 'about',
      questionKey: 'space.guides.whatAreSpaces',
      question: 'What are spaces?',
      order: 0,
      answerKey: 'space.help.about.answer',
      answer:
        'Spaces store files you want to keep across sessions instead of tying them to a single chat.\nYour Personal space is always available when Spaces is enabled, and your organization may provide shared spaces too.',
      keywords: ['files', 'personal', 'storage', 'shared', 'library'],
    },
    {
      id: 'use',
      questionKey: 'space.guides.howDoIKeepASessionFile',
      question: 'How do I keep a session file?',
      order: 1,
      answerKey: 'space.help.use.answer',
      answer:
        "Move an artifact from your session into a space to keep it long term, then open Space to browse saved files.\nIf that space already has a file with the same name, Po won't overwrite it. Ask Po to save the file under a new name, then move it.",
      keywords: ['artifacts', 'save', 'move', 'keep', 'folder'],
    },
  ],
} as const;
