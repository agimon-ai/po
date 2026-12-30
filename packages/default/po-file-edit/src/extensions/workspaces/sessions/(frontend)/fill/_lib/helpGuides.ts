/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'files',
  labelKey: 'fileEdit.guides.fileChanges',
  label: 'File changes',
  guides: [
    {
      id: 'about',
      questionKey: 'fileEdit.guides.whatFileChangesAreTracked',
      question: 'What file changes are tracked?',
      order: 0,
      answerKey: 'fileEdit.help.about.answer',
      answer:
        'File changes tracks every file Po edits in this session and shows diffs even in folders that do not use Git.\nBinary files and files larger than 1 MB are listed without inline diff previews.',
      keywords: ['diff', 'tracking', 'edits', 'files', 'changes', 'patch'],
    },
    {
      id: 'use',
      questionKey: 'fileEdit.guides.howDoIReviewFileChanges',
      question: 'How do I review file changes?',
      order: 1,
      answerKey: 'fileEdit.help.use.answer',
      answer:
        '1. Select a file in the Activity dock to inspect its diff or preview.\n2. Highlight lines to add comments.\n3. Choose Send review to send all your comments to Po together.',
      keywords: ['comments', 'review', 'diff', 'preview', 'feedback'],
    },
  ],
} as const;
