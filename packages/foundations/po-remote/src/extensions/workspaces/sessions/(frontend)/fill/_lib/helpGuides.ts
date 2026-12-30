/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'access',
  labelKey: 'remote.guides.remoteAccess',
  label: 'Remote access',
  guides: [
    {
      id: 'about',
      questionKey: 'remote.guides.whatDoesRemoteAccessDo',
      question: 'What does remote access do?',
      order: 0,
      answerKey: 'remote.help.about.answer',
      answer:
        'Remote access lets you reach your Po host from your phone or another desktop.\nPrivate relay and tunnel connections work independently, and each device must be paired before it can connect.',
      keywords: ['phone', 'pairing', 'mobile', 'remote', 'relay', 'tunnel'],
    },
    {
      id: 'connect',
      questionKey: 'remote.guides.howDoIConnectADevice',
      question: 'How do I connect a device?',
      order: 1,
      answerKey: 'remote.help.connect.answer',
      answer:
        '1. Open Remote access from the top bar on desktop to turn on a connection and pair your phone or browser.\n2. Open Settings > Remote control to configure persistent tunnel and session expiry options.',
      keywords: ['tunnel', 'relay', 'settings', 'pair', 'qr', 'cloudflare'],
    },
  ],
} as const;
