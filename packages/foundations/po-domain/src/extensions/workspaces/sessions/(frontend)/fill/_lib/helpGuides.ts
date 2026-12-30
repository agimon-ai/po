/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'customise',
  labelKey: 'domain.guides.domains',
  label: 'Domains',
  guides: [
    {
      id: 'about',
      questionKey: 'domain.guides.whatAreDomains',
      question: 'What are domains?',
      order: 0,
      answerKey: 'domain.help.about.answer',
      answer:
        'Domains group skills, agents, and MCP servers so you can turn on a focused bundle of context for a session.\nThey work alongside your preset and do not install new host plugins.',
      keywords: ['skills', 'plugins', 'mcp', 'bundles', 'agents', 'claude', 'codex'],
    },
    {
      id: 'use',
      questionKey: 'domain.guides.howDoIChooseDomains',
      question: 'How do I choose domains?',
      order: 1,
      answerKey: 'domain.help.use.answer',
      answer:
        'Use the Domains picker in the session footer, or send /domains to combine one or more domains for this session.\nOpen Settings > Plugins to organize domains and add Codex or Claude Code plugins.',
      keywords: ['selection', 'command', 'settings', 'plugins', 'picker', 'slash'],
    },
  ],
} as const;
