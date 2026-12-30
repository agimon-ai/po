/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'files',
  label: 'Artifacts',
  labelKey: 'artifacts.help.label',
  guides: [
    {
      id: 'about',
      questionKey: 'artifacts.help.about.question',
      answerKey: 'artifacts.help.about.answer',
      question: 'What are artifacts?',
      order: 0,
      answer:
        'Artifacts are deliverables Po creates for this session, such as reports, images, and exports.\nOrdinary code edits stay in your project folder.',
      keywords: ['files', 'deliverables', 'pdf', 'markdown', 'exports'],
    },
    {
      id: 'find',
      questionKey: 'artifacts.help.find.question',
      answerKey: 'artifacts.help.find.answer',
      question: 'Where do I find files Po made?',
      order: 1,
      answer:
        'Open Artifacts to see up to 6 recent session files and switch across installed categories.\nMove artifacts to a Space, share a temporary download link, or save a copy. Temporary scratch files are read-only here: use Save to download a copy.',
      keywords: ['preview', 'recent', 'downloads', 'dock'],
    },
  ],
} satisfies {
  version: 1;
  category: 'files';
  label: string;
  labelKey: string;
  guides: {
    questionKey: string;
    answerKey: string;
    id: string;
    question: string;
    answer: string;
    keywords?: string[];
    order?: number;
  }[];
};
