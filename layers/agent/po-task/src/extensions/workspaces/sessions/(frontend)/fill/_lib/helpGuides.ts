/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'work',
  labelKey: 'task.guides.tasks',
  label: 'Tasks',
  guides: [
    {
      id: 'about',
      questionKey: 'task.guides.whatDoTasksKeepTrackOf',
      question: 'What do tasks keep track of?',
      order: 0,
      answerKey: 'task.help.about.answer',
      answer:
        'Tasks keep a persistent checklist of work items, their status, and what depends on what, even in long sessions.\nOpen a task to Edit it, Message or Stop the subagent working on it, Remove it, or Retry it when it failed. Po applies each change for you; the task shows Sent until it lands, and Not applied yet with Resend if it does not.',
      keywords: ['dependencies', 'delegation', 'checklist', 'todo', 'graph'],
    },
    {
      id: 'use',
      questionKey: 'task.guides.howDoICreateAndCheckTasks',
      question: 'How do I create and check tasks?',
      order: 1,
      answerKey: 'task.help.use.answer',
      answer:
        'Ask Po to break your work into tasks and note any ordering requirements.\nOpen Tasks in Activity to inspect the task list and dependencies, or ask Po to update any item.',
      keywords: ['status', 'progress', 'tasks', 'activity', 'track'],
    },
  ],
} as const;
