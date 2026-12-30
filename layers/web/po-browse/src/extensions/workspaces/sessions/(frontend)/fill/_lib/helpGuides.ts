/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'tools',
  labelKey: 'browse.guides.browser',
  label: 'Browser',
  guides: [
    {
      id: 'about',
      questionKey: 'browse.guides.whatCanPoDoInABrowser',
      question: 'What can Po do in a browser?',
      order: 0,
      answerKey: 'browse.help.about.answer',
      answer:
        'Po can open web pages, click buttons, fill forms, capture screenshots, and download files using the session browser.',
      keywords: ['web', 'browser', 'screenshots', 'forms', 'scrape', 'chrome'],
    },
    {
      id: 'usage',
      questionKey: 'browse.guides.howDoIUseTheSessionBrowser',
      question: 'How do I use the session browser?',
      order: 1,
      answerKey: 'browse.help.usage.answer',
      answer:
        'Ask Po to visit a URL and describe what you want checked or completed.\nOpen the Browsers tab or the Browser section in Activity to watch tabs live, take snapshots, or put a browser to sleep. Agents drive the browser through the browser code-mode API.',
      keywords: ['website', 'tabs', 'automation', 'url', 'live', 'api'],
    },
  ],
} as const;
