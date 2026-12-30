/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'work',
  labelKey: 'calendar.ui.calendar',
  label: 'Calendar',
  guides: [
    {
      id: 'schedule',
      questionKey: 'calendar.help.scheduleQuestion',
      question: 'How do I schedule a prompt?',
      order: 0,
      answerKey: 'calendar.help.scheduleAnswer',
      answer:
        'Ask Po to schedule a prompt, send /calendar, or open the Calendar page to create an event.\nConfirm the schedule when prompted. Local schedules run while your Po host stays running; signed-in Po Cloud hosts can also run schedules in the cloud.',
      keywords: ['schedule', 'reminder', 'calendar', 'cloud', 'automation', 'prompt'],
    },
    {
      id: 'repeat',
      questionKey: 'calendar.help.repeatQuestion',
      question: 'Can Po run something on a repeat?',
      order: 1,
      answerKey: 'calendar.help.repeatAnswer',
      answer:
        'Yes. Calendar supports one-time runs, repeating intervals, and cron schedules with a timezone.\nRepeating intervals run once right away when created. If a host is offline when a run is due, missed runs are skipped instead of piling up.',
      keywords: ['cron', 'interval', 'recurring', 'schedule', 'timezone', 'repeat'],
    },
  ],
} as const;
