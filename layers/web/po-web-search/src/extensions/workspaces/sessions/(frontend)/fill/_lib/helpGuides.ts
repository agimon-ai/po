/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'tools',
  labelKey: 'webSearch.guides.webSearch',
  label: 'Web search',
  guides: [
    {
      id: 'about',
      questionKey: 'webSearch.guides.whatCanWebSearchDo',
      question: 'What can web search do?',
      order: 0,
      answerKey: 'webSearch.help.about.answer',
      answer:
        'Po can search the web through your connected ChatGPT account and return answers with source links.\nSearch checks indexed results by default; use Browser when you need Po to open a live page.',
      keywords: ['search', 'internet', 'web', 'citations', 'sources'],
    },
    {
      id: 'usage',
      questionKey: 'webSearch.guides.howDoIAskPoToSearchTheWeb',
      question: 'How do I ask Po to search the web?',
      order: 1,
      answerKey: 'webSearch.help.usage.answer',
      answer:
        '1. Sign in to OpenAI Codex in Settings > Providers.\n2. Ask Po to look up a topic and cite its sources.\nAvailability and limits depend on your account.',
      keywords: ['sources', 'research', 'chatgpt', 'login', 'lookup'],
    },
  ],
} as const;
