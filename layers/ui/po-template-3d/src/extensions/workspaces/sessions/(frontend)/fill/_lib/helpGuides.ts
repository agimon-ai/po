export const helpGuides = {
  version: 1,
  category: 'customise',
  labelKey: 'template3d.layout.label',
  label: 'Outback',
  guides: [
    {
      id: 'about',
      questionKey: 'template3d.guides.about',
      question: 'Where can I use Outback?',
      order: 0,
      answerKey: 'template3d.layout.platformNote',
      answer: 'Outback requires WebGL2 in this browser. Your phone app keeps its current layout.',
      keywords: ['studio', 'layout', 'web'],
    },
    {
      id: 'choose',
      questionKey: 'template3d.guides.choose',
      question: 'How do I choose Outback?',
      order: 1,
      answerKey: 'template3d.guides.chooseAnswer',
      answer:
        'Open Settings > Appearance > Layout. Choose Check compatibility for Outback. If this browser passes the check, select Outback and save. Your phone layout stays the same.',
      keywords: ['layout', 'settings', 'compatibility'],
    },
  ],
} as const;
