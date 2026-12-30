/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'tools',
  labelKey: 'imageGen.guides.imageGeneration',
  label: 'Image generation',
  guides: [
    {
      id: 'about',
      questionKey: 'imageGen.guides.whatCanImageGenerationDo',
      question: 'What can image generation do?',
      order: 0,
      answerKey: 'imageGen.help.about.answer',
      answer:
        'Po can generate a new image from a text description or edit an existing image you share.\nGenerated PNGs appear inline in the conversation and can be saved to your session artifacts or workspace.',
      keywords: ['pictures', 'png', 'art', 'draw', 'edit', 'images'],
    },
    {
      id: 'usage',
      questionKey: 'imageGen.guides.howDoIGenerateOrEditAnImage',
      question: 'How do I generate or edit an image?',
      order: 1,
      answerKey: 'imageGen.help.usage.answer',
      answer:
        '1. Sign in to OpenAI Codex in Settings > Providers.\n2. Describe the image you want, or attach an image and explain the edits.\nUsage counts toward your connected account limits.',
      keywords: ['pictures', 'editing', 'chatgpt', 'openai', 'generate'],
    },
  ],
} as const;
