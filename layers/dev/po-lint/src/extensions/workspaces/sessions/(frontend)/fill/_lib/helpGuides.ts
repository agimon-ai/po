/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'build',
  labelKey: 'lint.guides.codeReview',
  label: 'Code review',
  guides: [
    {
      id: 'about',
      questionKey: 'lint.guides.whatDoesAutomaticCodeReviewCheck',
      question: 'What does automatic code review check?',
      order: 0,
      answerKey: 'lint.help.about.answer',
      answer:
        'Po checks edited files against your repository rules. New findings appear once on tool results, up to 10 warnings at a time. Warnings stay selectable in Review and never restart the conversation.\nWhen a review agent is bound (Team enabled), errors go to Po on their own, and an incomplete review is retried when the agent settles.\nAfter 3 automatic follow-ups in a row, Po pauses and tells you. Send errors to Po resumes.\nWithout a review agent, only rules and preflight run, and nothing is retried or sent automatically.\nModel-based review rules use your AI provider.',
      keywords: ['lint', 'rules', 'checks', 'errors', 'quality'],
    },
    {
      id: 'findings',
      questionKey: 'lint.guides.howDoIActOnReviewFindings',
      question: 'How do I act on review findings?',
      order: 1,
      answerKey: 'lint.help.findings.answer',
      answer:
        '1. Open Review in Activity (or press c r on desktop) to view errors and warnings.\n2. Check the warnings you want addressed; the bar shows how many are selected.\n3. Choose Ask Po to fix to fix them, or Update rules instead on desktop (Update rules on phone) to change a rule.\n"Asked Po" means delivered, not fixed. The list shows current findings: when a file changes, its findings leave until the next review.',
      keywords: ['warnings', 'fix', 'review', 'activity', 'shortcut'],
    },
  ],
} as const;
