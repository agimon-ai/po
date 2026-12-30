export const helpGuides = {
  version: 1,
  category: 'access',
  labelKey: 'environment.guides.label',
  label: 'Environments',
  guides: [
    {
      id: 'switch',
      questionKey: 'environment.guides.switch.question',
      question: 'How do I switch environments for this session?',
      order: 0,
      answerKey: 'environment.guides.switch.answer',
      answer:
        'Open Environment in the session menu or tap the environment in the session header. Choose an environment, review the account changes, then confirm. Pin an environment to keep it for this session, or choose Follow host to use the host preference.',
      keywords: ['session', 'pin', 'account', 'host'],
    },
    {
      id: 'manage',
      questionKey: 'environment.guides.manage.question',
      question: 'How do I check settings without switching environments?',
      order: 1,
      answerKey: 'environment.guides.manage.answer',
      answer:
        'Open Vault in Settings and select an environment to browse its secrets and settings. Browsing does not switch your session. Choose Manage environments to create a profile or change the host preference. Pinned sessions keep their choice.',
      keywords: ['vault', 'settings', 'profile', 'preference'],
    },
  ],
} as const;
