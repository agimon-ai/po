/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'customise',
  labelKey: 'templateElegant.guides.elegantTemplate',
  label: 'Elegant template',
  guides: [
    {
      id: 'about',
      questionKey: 'templateElegant.guides.whatDoesTheElegantTemplateOffer',
      question: 'What does the Elegant template offer?',
      order: 0,
      answerKey: 'templateElegant.help.about.answer',
      answer:
        'Elegant focuses on a centered reading column for the conversation.\nNavigation and Activity open in drawers, and session controls expand when you need them.',
      keywords: ['layout', 'minimal', 'reading', 'drawers'],
    },
    {
      id: 'usage',
      questionKey: 'templateElegant.guides.howDoISwitchToElegantOnTheWeb',
      question: 'How do I switch to Elegant on the web?',
      order: 1,
      answerKey: 'templateElegant.help.usage.answer',
      answer:
        '1. Open Settings > Appearance > Layout.\n2. Choose Host default or a workspace under Applies to.\n3. Select Elegant and click Set as default.\nYour tools and color theme stay the same.',
      keywords: ['layout', 'appearance', 'theme', 'default', 'workspace'],
    },
  ],
} as const;
