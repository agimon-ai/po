import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-task',
  description:
    'Track work as a task list with the tasks namespace, so the plan and its progress survive compaction, and hand tasks to background subagents. Use at the start of any request with three or more steps, when the person gives a list of things to do, or before delegating work.',
  kind: 'skill' as const,
  pinned: true,
  relations: [
    { kind: 'references' as const, skill: 'codemode-how-to-intelligence' },
    { kind: 'references' as const, skill: 'codemode-how-to-blocker' },
    { kind: 'references' as const, skill: 'codemode-how-to-wake', conditional: true },
    { kind: 'references' as const, skill: 'codemode-how-to-team' },
    { kind: 'references' as const, skill: 'codemode-how-to-calendar' },
    { kind: 'references' as const, skill: 'help-how-to-wake' },
    { kind: 'references' as const, skill: 'help-how-to-profile' },
    { kind: 'references' as const, skill: 'codemode-how-to-goal' },
    { kind: 'references' as const, skill: 'codemode-how-to-plan' },
  ],
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-task/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-task/SKILL.md'),
}));
