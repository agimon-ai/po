/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'customise',
  labelKey: 'templateDesktop.guides.desktopTemplate',
  label: 'Desktop template',
  guides: [
    {
      id: 'about',
      questionKey: 'templateDesktop.guides.whatDoesTheDesktopTemplateOffer',
      question: 'What does the Desktop template offer?',
      order: 0,
      answerKey: 'templateDesktop.help.about.answer',
      answer:
        'Desktop opens sessions in movable, resizable windows and remembers your arrangement between visits.\nUse the Po button at the bottom left to open sessions grouped by workspace.',
      keywords: ['windows', 'layout', 'multitasking', 'desktop'],
    },
    {
      id: 'usage',
      questionKey: 'templateDesktop.guides.howDoISwitchToDesktop',
      question: 'How do I switch to Desktop?',
      order: 1,
      answerKey: 'templateDesktop.help.usage.answer',
      answer:
        '1. Open Settings > Appearance > Layout.\n2. Choose Host default or a workspace under Applies to.\n3. Select Desktop and click Set as default.\nDesktop is web only and does not change your phone layout.',
      keywords: ['windows', 'layout', 'appearance', 'web', 'default'],
    },
  ],
} as const;
