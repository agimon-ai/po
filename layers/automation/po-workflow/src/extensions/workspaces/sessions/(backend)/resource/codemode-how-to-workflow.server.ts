import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-workflow',
  description:
    'Discover, launch, monitor and recover YAML workflows, use selected jobTools or track dynamic script graphs.',
  kind: 'skill' as const,
  pinned: true,
  relations: [
    { kind: 'references' as const, skill: 'help-how-to-workflow' },
    { kind: 'references' as const, skill: 'help-how-to-workflow-settings' },
    { kind: 'references' as const, skill: 'codemode-how-to-git' },
  ],
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-workflow/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-workflow/SKILL.md'),
}));
