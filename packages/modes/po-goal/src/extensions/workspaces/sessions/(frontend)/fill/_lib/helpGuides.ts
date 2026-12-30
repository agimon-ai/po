/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'work',
  labelKey: 'goal.guides.goal',
  label: 'Goal',
  guides: [
    {
      id: 'about',
      questionKey: 'goal.guides.whatIsAGoal',
      question: 'What is a goal?',
      order: 0,
      answerKey: 'goal.help.about.answer',
      answer:
        'A goal keeps Po focused on one objective across multiple turns until the work is verified.\nWhen work is idle and can continue, Po reminds the agent. When the agent requests completion, an independent reviewer checks the original evidence.',
      keywords: ['objective', 'autonomous', 'verify', 'mode', 'goal'],
    },
    {
      id: 'budget',
      questionKey: 'goal.guides.howDoISetAGoalOrTokenBudget',
      question: 'How do I set a goal or token budget?',
      order: 1,
      answerKey: 'goal.help.budget.answer',
      answer:
        'Send /goal followed by what you want finished.\nTo cap spending, add a token budget such as /goal --tokens 100k or /goal --tokens 1.5m before your objective.',
      keywords: ['limit', 'tokens', 'budget', 'slash', 'goal'],
    },
  ],
} as const;
