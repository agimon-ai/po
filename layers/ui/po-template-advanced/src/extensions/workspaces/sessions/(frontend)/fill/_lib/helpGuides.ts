/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'customise',
  labelKey: 'templateAdvanced.guides.advancedTemplate',
  label: 'Advanced template',
  guides: [
    {
      id: 'about',
      questionKey: 'templateAdvanced.guides.whatDoesTheAdvancedTemplateOffer',
      question: 'What does the Advanced template offer?',
      order: 0,
      answerKey: 'templateAdvanced.help.about.answer',
      answer:
        'Advanced keeps workspace and session navigation visible on desktop alongside the Activity dock.\nOn phone, panels open in slide-over drawers.',
      keywords: ['layout', 'sidebar', 'dock', 'desktop', 'phone'],
    },
    {
      id: 'usage',
      questionKey: 'templateAdvanced.guides.howDoISwitchToAdvancedOnTheWeb',
      question: 'How do I switch to Advanced on the web?',
      order: 1,
      answerKey: 'templateAdvanced.help.usage.answer',
      answer:
        '1. Open Settings > Appearance > Layout.\n2. Choose Host default or a workspace under Applies to.\n3. Select Advanced and click Set as default.\nThis changes only the layout, not your tools or color theme.',
      keywords: ['layout', 'appearance', 'theme', 'default', 'workspace'],
    },
  ],
} as const;
