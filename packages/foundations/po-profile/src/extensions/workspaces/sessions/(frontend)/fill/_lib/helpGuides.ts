/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'customise',
  labelKey: 'profile.guides.profiles',
  label: 'Profiles',
  guides: [
    {
      id: 'about',
      questionKey: 'profile.guides.whatDoesAProfileChange',
      question: 'What does a profile change?',
      order: 0,
      answerKey: 'profile.help.about.answer',
      answer:
        'A profile gives Po a consistent persona, default environment settings, and long-term memory.\nSessions using the same profile name share that memory across repositories.',
      keywords: ['persona', 'memory', 'environment', 'identity', 'defaults'],
    },
    {
      id: 'switch',
      questionKey: 'profile.guides.howDoISwitchProfiles',
      question: 'How do I switch profiles?',
      order: 1,
      answerKey: 'profile.help.switch.answer',
      answer:
        'Send /profile to open the profile picker, or /profile <name> to select one directly.\nChoose None in the picker to clear the active profile.',
      keywords: ['profile', 'switch', 'picker', 'slash', 'clear'],
    },
  ],
} as const;
