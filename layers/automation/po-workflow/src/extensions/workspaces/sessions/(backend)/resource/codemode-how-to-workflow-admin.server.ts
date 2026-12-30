import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-workflow-admin',
  description: 'Scaffold workflow YAML and inspect, change or reload host and workspace recovery edit checks.',
  kind: 'skill' as const,
  pinned: true,
  relations: [
    { kind: 'references' as const, skill: 'help-how-to-workflow' },
    { kind: 'references' as const, skill: 'help-how-to-workflow-settings' },
    { kind: 'references' as const, skill: 'codemode-how-to-workflow' },
  ],
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-workflow-admin/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-workflow-admin/SKILL.md'),
}));
