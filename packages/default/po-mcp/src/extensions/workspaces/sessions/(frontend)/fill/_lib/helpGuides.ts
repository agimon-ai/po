/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'tools',
  labelKey: 'mcp.guides.mCPServers',
  label: 'MCP servers',
  guides: [
    {
      id: 'about',
      questionKey: 'mcp.guides.whatDoMCPServersDo',
      question: 'What do MCP servers do?',
      order: 0,
      answerKey: 'mcp.help.about.answer',
      answer:
        'MCP servers connect Po to external tools and data sources.\nOpen the Context panel in a session to inspect available tools, schemas, warnings, and sign-in status.',
      keywords: ['tools', 'connections', 'integrations', 'context', 'external'],
    },
    {
      id: 'use',
      questionKey: 'mcp.guides.howDoIAddAnMCPServer',
      question: 'How do I add an MCP server?',
      order: 1,
      answerKey: 'mcp.help.use.answer',
      answer:
        '1. Open MCP servers in repository settings for one repo, or Settings > MCP servers for servers shared across every repo.\n2. Choose Add server and confirm trust for any local command.\n3. Send /mcp status in a session to check live connections.',
      keywords: ['settings', 'status', 'add', 'oauth', 'repository'],
    },
  ],
} as const;
