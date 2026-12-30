/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'build',
  labelKey: 'git.help.label',
  label: 'Git and worktrees',
  guides: [
    {
      id: 'about',
      questionKey: 'git.guides.howDoWorktreesKeepSessionsSeparate',
      question: 'How do worktrees keep sessions separate?',
      order: 0,
      answerKey: 'git.help.about.answer',
      answer:
        'A Git worktree gives each session its own branch and working folder so parallel tasks do not overwrite each other.\nWhen creating a session in a Git repository, choose Existing branch or New branch, or pick No branch to work directly in the workspace folder.',
      keywords: ['git', 'branch', 'checkout', 'worktree', 'parallel', 'repo'],
    },
    {
      id: 'review',
      questionKey: 'git.guides.howDoIReviewChangesAndSendFeedback',
      question: 'How do I review changes and send feedback?',
      order: 1,
      answerKey: 'git.help.review.answer',
      answer:
        '1. Open the Diff row under Git in Activity, or press g d on desktop.\n2. Select lines to add inline review comments.\n3. Choose Send review to deliver all your comments to Po in one message.',
      keywords: ['git', 'diff', 'review', 'comments', 'changes', 'pr'],
    },
  ],
} as const;
