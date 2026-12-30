import type { SlotDataFill } from '@agimon-ai/po-core/web';

import type { HelpGuideSet } from '../../../../../../types/helpGuides';

/** Story-only examples grounded in each owning package. Runtime never imports this file. */
export const helpGuidesFixtures: SlotDataFill<HelpGuideSet>[] = [
  {
    pluginId: 'help',
    id: 'Help',
    order: 0,
    data: {
      version: 1,
      category: 'start',
      label: 'Help',
      guides: [
        {
          id: 'about',
          question: 'What does Help mode do?',
          order: 0,
          answer:
            'Help mode gives Po package guides and read-only setup diagnostics so it can troubleshoot your workspace.\nIt does not change settings or grant extra permissions.',
          keywords: ['setup', 'diagnostics', 'troubleshoot', 'help'],
        },
        {
          id: 'toggle',
          question: 'How do I turn Help on or off?',
          order: 1,
          answer:
            'Use the mode menu, or send /po-help or /mode help.\nHelp works alongside your other tools and modes without changing their rules.',
          keywords: ['mode', 'toggle', 'po-help', 'slash'],
        },
        {
          id: 'start-session',
          question: 'How do I start a new session?',
          order: 2,
          answer:
            'Choose New session from Home or a workspace in the sidebar.\nPick a folder or Git branch, type your request in the composer, and send it. Po keeps each session and its files separate.',
          keywords: ['new', 'session', 'workspace', 'getting started', 'chat'],
        },
        {
          id: 'connect-provider',
          question: 'How do I connect an AI provider?',
          order: 3,
          answer:
            'Open Settings > Providers to sign in or add an API key.\nOnce connected, your models appear in the model picker.',
          keywords: ['login', 'provider', 'api key', 'oauth', 'claude', 'chatgpt', 'openai', 'anthropic'],
        },
        {
          id: 'pick-model',
          question: 'How do I pick or switch models?',
          order: 4,
          answer:
            'Use the model selector in the session footer, or send /model in chat to switch models or thinking level.\nYou can change models at any time without losing session history.',
          keywords: ['model', 'thinking', 'reasoning', 'switch', 'llm'],
        },
        {
          id: 'switch-mode',
          question: 'How do I switch modes in a session?',
          order: 5,
          answer:
            'Open the mode menu in the composer or send /mode to turn modes such as Plan, Goal, Voice, or Help on or off.\nModes change how Po works on a task without restarting your session.',
          keywords: ['mode', 'plan', 'goal', 'voice', 'slash'],
        },
        {
          id: 'presets',
          question: 'How do presets choose which plugins are active?',
          order: 6,
          answer:
            'A preset groups the plugins and tools a session starts with.\nOpen Plugins > Presets or Settings > Extensions to edit your defaults, or send /preset to check or switch presets.',
          keywords: ['preset', 'plugins', 'tools', 'defaults', 'layers'],
        },
        {
          id: 'appearance-language',
          question: 'How do I change the theme, layout, or language?',
          order: 7,
          answer:
            'Open Settings > Appearance to pick a light or dark color theme, background, and desktop layout.\nOpen Settings > Language to switch the interface language.',
          keywords: ['theme', 'dark', 'light', 'layout', 'language', 'locale', 'appearance'],
        },
      ],
    },
  },
  {
    pluginId: 'artifact',
    id: 'Artifacts',
    order: 10,
    data: {
      version: 1,
      category: 'files',
      label: 'Artifacts',
      guides: [
        {
          id: 'about',
          question: 'What are artifacts?',
          order: 0,
          answer:
            'Artifacts are deliverables Po creates for this session, such as reports, images, and exports.\nOrdinary code edits stay in your project folder.',
          keywords: ['files', 'deliverables', 'pdf', 'markdown', 'exports'],
        },
        {
          id: 'find',
          question: 'Where do I find files Po made?',
          order: 1,
          answer:
            'Open Artifacts to see up to 6 recent session files and switch across installed categories.\nMove artifacts to a Space, share a temporary download link, or save a copy. Temporary scratch files are read-only here: use Save to download a copy.',
          keywords: ['preview', 'recent', 'downloads', 'dock'],
        },
      ],
    },
  },
  {
    pluginId: 'calendar',
    id: 'Calendar',
    order: 20,
    data: {
      version: 1,
      category: 'work',
      label: 'Calendar',
      guides: [
        {
          id: 'schedule',
          question: 'How do I schedule a prompt?',
          order: 0,
          answer:
            'Ask Po to schedule a prompt, send /calendar, or open the Calendar page to create an event.\nConfirm the schedule when prompted. Local schedules run while your Po host stays running; signed-in Po Cloud hosts can also run schedules in the cloud.',
          keywords: ['schedule', 'reminder', 'calendar', 'cloud', 'automation', 'prompt'],
        },
        {
          id: 'repeat',
          question: 'Can Po run something on a repeat?',
          order: 1,
          answer:
            'Yes. Calendar supports one-time runs, repeating intervals, and cron schedules with a timezone.\nRepeating intervals run once right away when created. If a host is offline when a run is due, missed runs are skipped instead of piling up.',
          keywords: ['cron', 'interval', 'recurring', 'schedule', 'timezone', 'repeat'],
        },
      ],
    },
  },
  {
    pluginId: 'goal',
    id: 'Goal',
    order: 30,
    data: {
      version: 1,
      category: 'work',
      label: 'Goal',
      guides: [
        {
          id: 'about',
          question: 'What is a goal?',
          order: 0,
          answer:
            'A goal keeps Po focused on one objective across multiple turns until the work is verified.\nWhen work is idle and can continue, Po reminds the agent. When the agent requests completion, an independent reviewer checks the original evidence.',
          keywords: ['objective', 'autonomous', 'verify', 'mode', 'goal'],
        },
        {
          id: 'budget',
          question: 'How do I set a goal or token budget?',
          order: 1,
          answer:
            'Send /goal followed by what you want finished.\nTo cap spending, add a token budget such as /goal --tokens 100k or /goal --tokens 1.5m before your objective.',
          keywords: ['limit', 'tokens', 'budget', 'slash', 'goal'],
        },
      ],
    },
  },
  {
    pluginId: 'author',
    id: 'Author',
    order: 40,
    data: {
      version: 1,
      category: 'files',
      label: 'Author',
      guides: [
        {
          id: 'review',
          question: 'How do I review a document with Po?',
          order: 0,
          answer:
            'Open a document, Markdown file, PDF, or image in Author to highlight text, add comments, or mark areas on images.\nMessages sent from the file tab automatically include that document as context for Po.',
          keywords: ['document', 'markdown', 'pdf', 'annotate', 'comments', 'review', 'image'],
        },
        {
          id: 'agent',
          question: 'Can Po use a document I open?',
          order: 1,
          answer:
            'Yes. Po can open, read, and edit the same Author documents you open, using the same editing and feedback tools.',
          keywords: ['canvas', 'collaborate', 'edit', 'document', 'files'],
        },
      ],
    },
  },
];

export const helpLongContentFixture: SlotDataFill<HelpGuideSet>[] = [
  {
    pluginId: 'example',
    id: 'Long',
    order: 0,
    data: {
      version: 1,
      label: 'A package with a longer name',
      guides: [
        {
          id: 'long',
          question: 'How do I keep a longer answer readable when it includes several steps and a very long file name?',
          answer:
            "These are plain-text answers.\n\n1. Open the session's activity dock.\n2. Search by question, answer, keyword or package name.\n3. Expand a question to read its answer.\n\n**This stays literal**, as does [a link](https://example.com).\n\nA long filename still wraps:\n" +
            'longfilename'.repeat(18) +
            '.txt\n\nYou can keep reading without scrolling sideways.',
        },
      ],
    },
  },
];

/** The full catalog shape, with representative guide text from the five seeds. */
const catalogTopics = [
  ['po-task', 'work', 'Tasks'],
  ['po-team', 'work', 'Team'],
  ['po-user-feedback', 'work', 'Questions'],
  ['po-workflow', 'work', 'Workflows'],
  ['po-git', 'build', 'Git and worktrees'],
  ['po-ios', 'build', 'iOS'],
  ['po-lint', 'build', 'Code review'],
  ['po-style-system', 'build', 'Design system'],
  ['po-template-advanced', 'customise', 'Advanced template'],
  ['po-template-desktop', 'customise', 'Desktop template'],
  ['po-template-elegant', 'customise', 'Elegant template'],
  ['po-browse', 'tools', 'Browser'],
  ['po-image-gen', 'tools', 'Image generation'],
  ['po-spreadsheet', 'files', 'Spreadsheets'],
  ['po-web-search', 'tools', 'Web search'],
  ['po-autocompact', 'access', 'Compaction'],
  ['po-codemode', 'tools', 'Code mode'],
  ['po-file-edit', 'files', 'File changes'],
  ['po-log', 'access', 'Logs'],
  ['po-mcp', 'tools', 'MCP servers'],
  ['po-prompt', 'customise', 'Prompts'],
  ['po-runner', 'tools', 'Runner'],
  ['po-scaffold', 'files', 'Project scaffolds'],
  ['po-space', 'files', 'Spaces'],
  ['po-approval', 'work', 'Approvals'],
  ['po-domain', 'customise', 'Domains'],
  ['po-infinite-canvas', 'files', 'Canvas'],
  ['po-notification', 'access', 'Notifications'],
  ['po-profile', 'customise', 'Profiles'],
  ['po-remote', 'access', 'Remote access'],
  ['po-session-mcp', 'access', 'Session MCP'],
  ['po-skill', 'customise', 'Skills'],
  ['po-vault', 'access', 'Secrets'],
  ['po-computer-use', 'tools', 'Computer use'],
  ['po-plan', 'work', 'Plan'],
  ['po-voice', 'work', 'Voice'],
] as const;

export const helpCatalogFixture: SlotDataFill<HelpGuideSet>[] = [
  ...helpGuidesFixtures,
  ...catalogTopics.map(([id, category, label], order) => ({
    pluginId: id,
    id,
    order: 100 + order,
    data: {
      version: 1 as const,
      category,
      label,
      guides: [
        { id: 'about', question: `What is ${label}?`, answer: `Help for ${label}.` },
        { id: 'use', question: `How do I use ${label}?`, answer: `Getting started with ${label}.` },
      ],
    },
  })),
];
