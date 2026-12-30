/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'work',
  labelKey: 'team.guides.team',
  label: 'Team',
  guides: [
    {
      id: 'about',
      questionKey: 'team.guides.whatDoesTeamDoForMe',
      question: 'What does Team do for me?',
      order: 0,
      answerKey: 'team.help.about.answer',
      answer:
        'Team lets Po run specialist subagents in the background and coordinate with them while you keep chatting.\nIt works on its own or alongside Tasks, where Tasks tracks the work list and Team runs the agents.',
      keywords: ['agents', 'subagents', 'background', 'delegate', 'multi-agent'],
    },
    {
      id: 'use',
      questionKey: 'team.guides.howDoIUseAndMonitorATeam',
      question: 'How do I use and monitor a team?',
      order: 1,
      answerKey: 'team.help.use.answer',
      answer:
        'Ask Po to delegate work or run independent tasks in parallel.\nOpen Agents in Activity to inspect active runs, and tell Po if you want to steer or stop an agent.',
      keywords: ['parallel', 'stop', 'monitor', 'activity', 'steer'],
    },
  ],
} as const;
