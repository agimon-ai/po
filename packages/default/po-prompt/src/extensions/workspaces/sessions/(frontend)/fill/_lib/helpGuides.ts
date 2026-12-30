/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'customise',
  labelKey: 'prompts.guides.prompts',
  label: 'Prompts',
  guides: [
    {
      id: 'about',
      questionKey: 'prompts.guides.whatAreSavedPrompts',
      question: 'What are saved prompts?',
      order: 0,
      answerKey: 'prompts.help.about.answer',
      answer:
        'Saved prompts are reusable message templates you can run in any session.\nOpen Prompt template on desktop, Prompts in the composer menu on phone, or send /prompts to pick one.',
      keywords: ['templates', 'reuse', 'snippets', 'slash', 'prompts'],
    },
    {
      id: 'use',
      questionKey: 'prompts.guides.howDoISaveOrManagePrompts',
      question: 'How do I save or manage prompts?',
      order: 1,
      answerKey: 'prompts.help.use.answer',
      answer:
        'Use the Save as prompt action on any message you sent to turn it into a reusable template.\nOpen Prompt template on desktop or Prompts on phone to create, edit, or delete templates.',
      keywords: ['save', 'library', 'edit', 'delete', 'message'],
    },
  ],
} as const;
