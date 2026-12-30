/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'start',
  labelKey: 'help.guides.help',
  label: 'Help',
  guides: [
    {
      id: 'about',
      questionKey: 'help.guides.whatDoesHelpModeDo',
      question: 'What does Help mode do?',
      order: 0,
      answerKey: 'help.help.about.answer',
      answer:
        'Help mode gives Po package guides and read-only setup diagnostics so it can troubleshoot your workspace.\nIt does not change settings or grant extra permissions.',
      keywords: ['setup', 'diagnostics', 'troubleshoot', 'help'],
    },
    {
      id: 'toggle',
      questionKey: 'help.guides.howDoITurnHelpOnOrOff',
      question: 'How do I turn Help on or off?',
      order: 1,
      answerKey: 'help.help.toggle.answer',
      answer:
        'Use the mode menu, or send /po-help or /mode help.\nHelp works alongside your other tools and modes without changing their rules.',
      keywords: ['mode', 'toggle', 'po-help', 'slash'],
    },
    {
      id: 'start-session',
      questionKey: 'help.help.startSession.question',
      question: 'How do I start a new session?',
      order: 2,
      answerKey: 'help.help.startSession.answer',
      answer:
        'Choose New session from Home or a workspace in the sidebar.\nPick a folder or Git branch, type your request in the composer, and send it. Po keeps each session and its files separate.',
      keywords: ['new', 'session', 'workspace', 'getting started', 'chat'],
    },
    {
      id: 'connect-provider',
      questionKey: 'help.help.connectProvider.question',
      question: 'How do I connect an AI provider?',
      order: 3,
      answerKey: 'help.help.connectProvider.answer',
      answer:
        'Open Settings > Providers to sign in or add an API key.\nOnce connected, your models appear in the model picker.',
      keywords: ['login', 'provider', 'api key', 'oauth', 'claude', 'chatgpt', 'openai', 'anthropic'],
    },
    {
      id: 'pick-model',
      questionKey: 'help.help.pickModel.question',
      question: 'How do I pick or switch models?',
      order: 4,
      answerKey: 'help.help.pickModel.answer',
      answer:
        'Use the model selector in the session footer, or send /model in chat to switch models or thinking level.\nYou can change models at any time without losing session history.',
      keywords: ['model', 'thinking', 'reasoning', 'switch', 'llm'],
    },
    {
      id: 'switch-mode',
      questionKey: 'help.help.switchMode.question',
      question: 'How do I switch modes in a session?',
      order: 5,
      answerKey: 'help.help.switchMode.answer',
      answer:
        'Open the mode menu in the composer or send /mode to turn modes such as Plan, Goal, Voice, or Help on or off.\nModes change how Po works on a task without restarting your session.',
      keywords: ['mode', 'plan', 'goal', 'voice', 'slash'],
    },
    {
      id: 'presets',
      questionKey: 'help.help.presets.question',
      question: 'How do presets choose which plugins are active?',
      order: 6,
      answerKey: 'help.help.presets.answer',
      answer:
        'A preset groups the plugins and tools a session starts with.\nOpen Plugins > Presets or Settings > Extensions to edit your defaults, or send /preset to check or switch presets.',
      keywords: ['preset', 'plugins', 'tools', 'defaults', 'layers'],
    },
    {
      id: 'appearance-language',
      questionKey: 'help.help.appearanceLanguage.question',
      question: 'How do I change the theme, layout, or language?',
      order: 7,
      answerKey: 'help.help.appearanceLanguage.answer',
      answer:
        'Open Settings > Appearance to pick a light or dark color theme, background, and desktop layout.\nOpen Settings > Language to switch the interface language.',
      keywords: ['theme', 'dark', 'light', 'layout', 'language', 'locale', 'appearance'],
    },
  ],
} as const;
