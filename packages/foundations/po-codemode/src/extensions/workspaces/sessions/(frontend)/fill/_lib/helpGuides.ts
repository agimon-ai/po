/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'tools',
  labelKey: 'codemode.guides.codeMode',
  label: 'Code mode',
  guides: [
    {
      id: 'about',
      questionKey: 'codemode.guides.whatIsCodeMode',
      question: 'What is code mode?',
      order: 0,
      answerKey: 'codemode.help.about.answer',
      answer:
        'Code mode lets Po discover tools from your active plugins and chain several steps together in a single TypeScript script.\nWhat Po can call depends on the plugins and services enabled in your session.',
      keywords: ['typescript', 'scripts', 'automation', 'tools', 'batch'],
    },
    {
      id: 'use',
      questionKey: 'codemode.guides.howDoIUseCodeMode',
      question: 'How do I use code mode?',
      order: 1,
      answerKey: 'codemode.help.use.answer',
      answer:
        'Just describe a multi-step task in plain language.\nPo writes and runs the script automatically, so you never have to write TypeScript yourself.',
      keywords: ['script', 'tools', 'multi-step', 'exec', 'discover'],
    },
  ],
} as const;
