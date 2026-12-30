import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-calendar',
  description:
    'Schedule durable prompts, workflows and plugin actions through the calendar namespace. Use for one-off, interval or cron events, assigned sessions, event history and recurring launcher discovery.',
  kind: 'skill' as const,
  pinned: true,
  relations: [
    { kind: 'references' as const, skill: 'codemode-how-to-task' },
    { kind: 'references' as const, skill: 'help-how-to-wake' },
  ],
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-calendar/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-calendar/SKILL.md'),
}));
