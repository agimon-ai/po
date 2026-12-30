/** Starter guidance shared by the web and native fills. */
export const helpGuides = {
  version: 1,
  category: 'work',
  labelKey: 'workflow.guides.workflows',
  label: 'Workflows',
  guides: [
    {
      id: 'about',
      questionKey: 'workflow.guides.whatCanWorkflowsDoForMe',
      question: 'What can workflows do for me?',
      order: 0,
      answerKey: 'workflow.help.about.answer',
      answer:
        'Workflows run multi-step jobs and agent tasks in the background in dependency order.\nPo tracks live progress and notifies your session when the run finishes.',
      keywords: ['automation', 'jobs', 'pipeline', 'ci', 'steps', 'background'],
    },
    {
      id: 'launch',
      questionKey: 'workflow.guides.howDoILaunchAndFollowAWorkflow',
      question: 'How do I launch and follow a workflow?',
      order: 1,
      answerKey: 'workflow.help.launch.answer',
      answer:
        '1. Ask Po to list available workflows and start one with your inputs.\n2. Open Workflows in Activity to follow each step and its logs.\nBecause workflow commands run on your host, only run workflow files you trust.',
      keywords: ['launch', 'runs', 'workflow', 'logs', 'activity'],
    },
  ],
} as const;
