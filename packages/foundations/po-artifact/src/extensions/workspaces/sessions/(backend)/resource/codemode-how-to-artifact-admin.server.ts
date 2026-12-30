import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

/** The artifactAdmin namespace is offered only in Help mode, so its guide is too. */
export default definePackageResource((resources) => ({
  name: 'codemode-how-to-artifact-admin',
  description:
    'Choose where new sessions in this workspace keep their artifact folders, through the artifactAdmin namespace.',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-artifact-admin/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-artifact-admin/SKILL.md'),
}));
