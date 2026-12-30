/** Starter guidance for the Video editor web help fill. */
export const helpGuides = {
  version: 1,
  category: 'files',
  labelKey: 'videoEditor.guides.videoEditor',
  label: 'Video editor',
  guides: [
    {
      id: 'about',
      questionKey: 'videoEditor.guides.whatCanIDoWithVideoEditor',
      question: 'What can I do with a HyperFrames video composition?',
      order: 0,
      answerKey: 'videoEditor.help.about.answer',
      answer:
        'Open any .hyperframes.html file in Author on your local machine to play and scrub the live HyperFrames Studio preview, toggle Source to edit HTML, and leave time-coded stage annotations with PNG frame evidence.',
      keywords: ['video', 'hyperframes', 'preview', 'timeline', 'mp4', 'render', 'stills'],
    },
    {
      id: 'requirements',
      questionKey: 'videoEditor.guides.whatDoesStudioNeed',
      question: 'What does HyperFrames Studio need to open a composition?',
      order: 1,
      answerKey: 'videoEditor.help.requirements.answer',
      answer:
        'HyperFrames Studio runs locally on 127.0.0.1 and requires a regular index.html file in the composition folder. Read-only actions like preview and lint never create index.html automatically.',
      keywords: ['hyperframes', 'studio', 'index.html', 'localhost', 'lint'],
    },
    {
      id: 'assets',
      questionKey: 'videoEditor.guides.howDoIAddArtifacts',
      question: 'How do I add images, video clips, or audio from Artifacts to a video project?',
      order: 2,
      answerKey: 'videoEditor.help.assets.answer',
      answer:
        'Use Add artifact in the video panel (or drag an Artifacts row onto the desktop panel) to copy supported media up to 128 MiB into the project assets/ folder without modifying the original file. Reference the returned assets/<name> path in your HyperFrames HTML.',
      keywords: ['artifact', 'assets', 'import', 'media', 'drag', 'copy', 'phone'],
    },
  ],
} as const;
