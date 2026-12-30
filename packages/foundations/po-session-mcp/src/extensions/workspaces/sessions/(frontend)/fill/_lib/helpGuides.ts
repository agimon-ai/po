/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'access',
  labelKey: 'sessionMcp.guides.sessionMCP',
  label: 'Session MCP',
  guides: [
    {
      id: 'about',
      questionKey: 'sessionMcp.guides.whatIsSessionMCP',
      question: 'What is Session MCP?',
      order: 0,
      answerKey: 'sessionMcp.help.about.answer',
      answer:
        "Session MCP shares this session's tools and skills with external MCP clients (inbound). External MCP servers Po uses (outbound) are configured in Host and Workspace settings.\nYou can inspect and revoke connected clients at any time.",
      keywords: ['client', 'tools', 'external', 'mcp', 'claude', 'cursor'],
    },
    {
      id: 'connect',
      questionKey: 'sessionMcp.guides.howDoIConnectAnMCPClient',
      question: 'How do I connect an MCP client?',
      order: 1,
      answerKey: 'sessionMcp.help.connect.answer',
      answer:
        '1. On desktop, open Session menu -> Connect MCP (or Workspace Settings -> Stable Session MCP addresses for workspace-owned URLs).\n2. Follow the setup dialog to authorize your client.\nOn phone, you can inspect and revoke connected clients from Insert -> MCP clients, while creating new clients stays on your computer.',
      keywords: ['connect', 'oauth', 'revoke', 'desktop', 'phone'],
    },
  ],
} as const;
