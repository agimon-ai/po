import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

// Listed only while Plan is selected, the same span the plan namespace is registered.
export default definePackageResource((resources) => ({
  name: 'codemode-how-to-plan',
  description:
    'Save and gather evidence for a plan through the plan namespace in exec. Use in Plan mode to save the plan you presented; ask for approval with the complete_plan tool.',
  kind: 'skill' as const,
  pinned: true,
  when: {
    state: { mode: 'plan' },
    attribution: { kind: 'mode' as const, name: 'plan' },
  },
  // Declared so the skill's links are known while Plan mode is off and its text is not read.
  relations: [
    { kind: 'references' as const, skill: 'codemode-how-to-goal' },
    { kind: 'references' as const, skill: 'codemode-how-to-task' },
  ],
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-plan/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-plan/SKILL.md'),
}));
