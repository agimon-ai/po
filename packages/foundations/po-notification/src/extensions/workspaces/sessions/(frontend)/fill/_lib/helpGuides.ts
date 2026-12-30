/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'access',
  labelKey: 'notification.guides.notifications',
  label: 'Notifications',
  guides: [
    {
      id: 'about',
      questionKey: 'notification.guides.whenDoesPoNotifyMe',
      question: 'When does Po notify me?',
      order: 0,
      answerKey: 'notification.help.about.answer',
      answer:
        'Po alerts you when a session needs your input, waits on an approval, or finishes a long run.\nTo receive push alerts on your phone, pair your device and allow notifications in Settings > Notifications.',
      keywords: ['push', 'approval', 'alerts', 'phone', 'settings', 'notifications'],
    },
    {
      id: 'send',
      questionKey: 'notification.guides.howDoISendANotification',
      question: 'How do I send a notification?',
      order: 1,
      answerKey: 'notification.help.send.answer',
      answer:
        'Send /notify followed by your message to post an in-app notice to connected clients.\nThis shows inside Po rather than sending a phone push alert.',
      keywords: ['notify', 'message', 'slash', 'alert', 'notice'],
    },
  ],
} as const;
