import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
// @scaffold-generated
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-workflow-settings',
  description:
    'Turn workflow recovery edit checks on or off for this host or workspace through the workflowAdmin namespace in Help mode. Use when trusted assistants refuse or skip edited workflows on recovery.',
  // Package maintenance guidance: searchable only while Help mode is active.
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  relations: [
    { kind: 'references' as const, skill: 'help-how-to-workflow' },
    { kind: 'references' as const, skill: 'codemode-how-to-workflow' },
  ],
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-workflow-settings/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-workflow-settings/SKILL.md'),
}));
