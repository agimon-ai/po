/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'files',
  label: 'Author',
  labelKey: 'author.help.label',
  guides: [
    {
      id: 'review',
      questionKey: 'author.help.review.question',
      answerKey: 'author.help.review.answer',
      question: 'How do I review a document with Po?',
      order: 0,
      answer:
        'Open a document, Markdown file, PDF, or image in Author to highlight text, add comments, or mark areas on images.\nMessages sent from the file tab automatically include that document as context for Po.',
      keywords: ['document', 'markdown', 'pdf', 'annotate', 'comments', 'review', 'image'],
    },
    {
      id: 'agent',
      questionKey: 'author.help.agent.question',
      answerKey: 'author.help.agent.answer',
      question: 'Can Po use a document I open?',
      order: 1,
      answer:
        'Yes. Po can open, read, and edit the same Author documents you open, using the same editing and feedback tools.',
      keywords: ['canvas', 'collaborate', 'edit', 'document', 'files'],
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
