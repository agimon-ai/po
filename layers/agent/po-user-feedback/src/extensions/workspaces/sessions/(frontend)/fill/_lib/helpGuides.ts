/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'work',
  labelKey: 'userFeedback.guides.questions',
  label: 'Questions',
  guides: [
    {
      id: 'about',
      questionKey: 'userFeedback.guides.whyDoesPoShowQuestionCards',
      question: 'Why does Po show question cards?',
      order: 0,
      answerKey: 'userFeedback.help.about.answer',
      answer:
        'When Po needs a decision before continuing, it sends a structured question card with options or a text field.\nUnanswered questions stay visible in Activity and on Home even if you reload or switch devices.',
      keywords: ['feedback', 'choices', 'input', 'clarify', 'prompt'],
    },
    {
      id: 'use',
      questionKey: 'userFeedback.guides.howDoIAnswerAQuestionFromPo',
      question: 'How do I answer a question from Po?',
      order: 1,
      answerKey: 'userFeedback.help.use.answer',
      answer:
        '1. Open Questions in Activity or tap the question card on Home.\n2. Pick an option or type your own reply, then submit.\nYou can also decline a question if you want Po to proceed differently.',
      keywords: ['answer', 'decline', 'reply', 'submit', 'card'],
    },
  ],
} as const;
