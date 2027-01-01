export const helpGuides = {
  version: 1,
  category: 'work',
  label: 'Home',
  labelKey: 'homeTabs.help.label',
  guides: [
    {
      id: 'about',
      questionKey: 'homeTabs.help.about.question',
      answerKey: 'homeTabs.help.about.answer',
      question: 'What are Home tabs?',
      answer:
        'Home starts with Today. Your assistant can add more tabs after it and fill them with widgets, such as progress or short facts.',
      order: 0,
    },
    {
      id: 'change',
      questionKey: 'homeTabs.help.change.question',
      answerKey: 'homeTabs.help.change.answer',
      question: 'How do I add, change or remove a Home tab?',
      answer:
        'Tell your assistant what you want to see on Home. It can add tabs and update widgets without asking. Removing a tab you asked for waits for your approval.',
      order: 1,
    },
  ],
};
