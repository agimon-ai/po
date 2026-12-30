export const helpGuides = {
  version: 1,
  category: 'work',
  label: 'Blockers',
  labelKey: 'blockers.help.label',
  guides: [
    {
      id: 'about',
      questionKey: 'blockers.help.about.question',
      answerKey: 'blockers.help.about.answer',
      question: 'What is a blocker?',
      answer: 'A blocker records what stops a task from moving forward. The assistant can keep working on other tasks.',
      order: 0,
    },
    {
      id: 'resolve',
      questionKey: 'blockers.help.resolve.question',
      answerKey: 'blockers.help.resolve.answer',
      question: 'Does resolving a blocker approve an action?',
      answer: 'No. Resolving a blocker means the obstacle is gone. Any required approval is still a separate decision.',
      order: 1,
    },
  ],
};
