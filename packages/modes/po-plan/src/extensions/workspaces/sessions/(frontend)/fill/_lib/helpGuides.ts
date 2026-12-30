/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'work',
  labelKey: 'plan.guides.plan',
  label: 'Plan',
  guides: [
    {
      id: 'about',
      questionKey: 'plan.guides.whatDoesPlanDoForMe',
      question: 'What does Plan do for me?',
      order: 0,
      answerKey: 'plan.help.about.answer',
      answer:
        'Plan mode has Po explore your repository and write a step-by-step plan before changing code.\nPo waits for your approval before starting implementation; Plan guides the workflow rather than acting as a security sandbox.',
      keywords: ['approval', 'read-only', 'design', 'spec', 'planning', 'mode'],
    },
    {
      id: 'use',
      questionKey: 'plan.guides.howDoIReviewAPlanBeforeImplementation',
      question: 'How do I review a plan before implementation?',
      order: 1,
      answerKey: 'plan.help.use.answer',
      answer:
        '1. Choose Plan in the mode menu (or send /mode plan) and describe your change.\n2. Open the Plan row in Activity to read or edit the saved plan.\n3. Approve the plan when you are ready for Po to implement it.',
      keywords: ['review', 'edit', 'approve', 'plan', 'activity'],
    },
  ],
} as const;
