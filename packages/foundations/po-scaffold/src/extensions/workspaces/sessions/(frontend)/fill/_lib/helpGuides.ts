/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'files',
  labelKey: 'scaffold.help.label',
  label: 'Templates',
  guides: [
    {
      id: 'about',
      questionKey: 'scaffold.help.about.question',
      question: 'What are templates?',
      order: 0,
      answerKey: 'scaffold.help.about.answer',
      answer:
        'Templates are reusable starters for new files and projects, such as reports, workbooks and plugins.\nPo can use built-in, plugin, and repository template sets.',
      keywords: ['scaffold', 'boilerplate', 'starter', 'generator', 'template', 'files'],
    },
    {
      id: 'use',
      questionKey: 'scaffold.help.use.question',
      question: 'How do I use or choose templates?',
      order: 1,
      answerKey: 'scaffold.help.use.answer',
      answer:
        'In Space, choose New, then From template, to create a file yourself. Or ask Po to list templates and preview one before creating files.\nOpen Settings > Templates to turn template sets on or off. To add a set, ask Po in Help mode.',
      keywords: ['preview', 'settings', 'scaffolds', 'templates', 'create'],
    },
  ],
} as const;
