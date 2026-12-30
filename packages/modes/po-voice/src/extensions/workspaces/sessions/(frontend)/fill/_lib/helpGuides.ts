/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'work',
  labelKey: 'voice.guides.voice',
  label: 'Voice',
  guides: [
    {
      id: 'about',
      questionKey: 'voice.guides.whatCanIDoWithVoice',
      question: 'What can I do with Voice?',
      order: 0,
      answerKey: 'voice.help.about.answer',
      answer:
        'Voice lets you dictate messages into the composer or hold a hands-free spoken conversation with Po.\nAllow microphone access and select a speech engine in Settings > Voice to use daily dictation.',
      keywords: ['microphone', 'dictation', 'speech', 'audio', 'talk', 'whisper'],
    },
    {
      id: 'use',
      questionKey: 'voice.guides.howDoIUseVoiceInASession',
      question: 'How do I use voice in a session?',
      order: 1,
      answerKey: 'voice.help.use.answer',
      answer:
        'Tap or click the microphone button in the composer to dictate text before sending.\nPress v e on desktop (or use the Voice section in Activity) to toggle hands-free mode, switch between daily work and Live, or mute your mic.',
      keywords: ['mute', 'live', 'shortcut', 'hands-free', 'voice', 'mode'],
    },
  ],
} as const;
