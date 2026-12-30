/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'tools',
  labelKey: 'computerUse.guides.computerUse',
  label: 'Computer use',
  guides: [
    {
      id: 'about',
      questionKey: 'computerUse.guides.whatCanComputerUseDoForMe',
      question: 'What can computer use do for me?',
      order: 0,
      answerKey: 'computerUse.help.about.answer',
      answer:
        'Computer use lets Po view and control an approved app window or your full desktop on a supported macOS Po Desktop host.\nYou pick the exact scope and time limit before Po can act.',
      keywords: ['desktop', 'permissions', 'macos', 'screen', 'gui', 'automation'],
    },
    {
      id: 'use',
      questionKey: 'computerUse.guides.howDoIStartAndStopComputerUse',
      question: 'How do I start and stop computer use?',
      order: 1,
      answerKey: 'computerUse.help.use.answer',
      answer:
        '1. On your Mac, turn on Settings > computer use, then allow Accessibility and Screen and system audio recording in Settings > permissions.\n2. Choose Computer Use from the mode menu, then ask Po to do the task. When Po asks for control, check the window and time limit, and approve only if they match.\n3. Stop control at any time from Activity or by pressing Cmd+Shift+Esc on the Mac.',
      keywords: ['stop', 'approval', 'permissions', 'shortcut', 'macos', 'mode'],
    },
  ],
} as const;
