export const helpGuides = {
  version: 1,
  category: 'work',
  labelKey: 'review.guides.reviews',
  label: 'Reviews',
  guides: [
    {
      id: 'settings',
      questionKey: 'review.guides.settings.question',
      question: 'Where can I change review settings?',
      order: 0,
      answerKey: 'review.guides.settings.answer',
      answer:
        'Open Settings > Reviews to see the reviews available on this computer. Changes save immediately. Workspaces inherit these settings unless this computer allows a workspace override.',
    },
    {
      id: 'checks',
      questionKey: 'review.guides.checks.question',
      question: 'What happens if I turn off model review?',
      order: 1,
      answerKey: 'review.guides.checks.answer',
      answer: 'Po skips the model review you turned off. Automated checks and mandatory policies still apply.',
    },
    {
      id: 'card',
      questionKey: 'review.guides.card.question',
      question: 'When does Review ask me for help?',
      order: 2,
      answerKey: 'review.guides.card.answer',
      answer:
        'Reviewers check each change and Po fixes what they find on its own. Review asks you only when the same problem comes back after 3 rounds of fixes (2 for a goal), or when Po keeps finding new problems. Open the Review card or press c r to give Po guidance, accept a finding for this session, or change the rule.',
    },
    {
      id: 'reviewer',
      questionKey: 'review.guides.reviewer.question',
      question: 'How does a plugin add a reviewer?',
      order: 3,
      answerKey: 'review.guides.reviewer.answer',
      answer:
        'A session plugin follows PO_REVIEW_ACTIVITY_CONTRACT from @agimon-ai/po-core/review, registers a reviewer with an id, label and escalateAfter, and calls beginRound before each automatic follow-up. The Review card adds a dot for it, and a review.detail data fill adds its detail view to the Review tab.',
    },
  ],
} as const;
