/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'files',
  labelKey: 'infiniteCanvas.guides.canvas',
  label: 'Canvas',
  guides: [
    {
      id: 'about',
      questionKey: 'infiniteCanvas.guides.whatIsAnInfiniteCanvas',
      question: 'What is an infinite canvas?',
      order: 0,
      answerKey: 'infiniteCanvas.help.about.answer',
      answer:
        'An infinite canvas arranges artifacts, component stories, notes, and frames on a visual board connected by labeled edges.\nBoards save as .canvas.json files and support comments pinned to cards, connectors, or spots on the board.',
      keywords: ['board', 'diagram', 'whiteboard', 'visual', 'notes', 'canvas'],
    },
    {
      id: 'start',
      questionKey: 'infiniteCanvas.guides.howDoIStartABoard',
      question: 'How do I start a board?',
      order: 1,
      answerKey: 'infiniteCanvas.help.start.answer',
      answer:
        'Open Artifacts, switch to Infinite canvas, and choose New canvas on desktop or phone to create a board, or open an existing session, temporary scratch, or repository board.\nRemoving a card removes it from the board only without deleting the file. If a save conflicts, choose Save a copy to keep your edits or confirm Reload to discard them and load disk state.',
      keywords: ['artifacts', 'new', 'desktop', 'phone', 'board'],
    },
  ],
} as const;
