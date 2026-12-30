/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'build',
  labelKey: 'styleSystem.guides.designSystem',
  label: 'Design system',
  guides: [
    {
      id: 'about',
      questionKey: 'styleSystem.guides.whatDoesTheDesignSystemIntegrationDo',
      question: 'What does the design system integration do?',
      order: 0,
      answerKey: 'styleSystem.help.about.answer',
      answer:
        'Po can discover your components, themes, and *.stories.* files, run design checks, and render story screenshots.\nSaved screenshots and the story browser live in the Style system tab in Activity.',
      keywords: ['components', 'themes', 'stories', 'storybook', 'ui', 'screenshots'],
    },
    {
      id: 'preview',
      questionKey: 'styleSystem.guides.howDoIPreviewAndRefineAStory',
      question: 'How do I preview and refine a story?',
      order: 1,
      answerKey: 'styleSystem.help.preview.answer',
      answer:
        '1. Open a *.stories.* file in Author and choose Preview, or browse stories from the Style system tab in Activity.\n2. Build the preview when prompted, then ask Po to update the story or component.\n3. Refresh the preview after edits to verify the result.',
      keywords: ['preview', 'author', 'stories', 'component', 'visual'],
    },
  ],
} as const;
