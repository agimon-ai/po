import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

/** The teamConfig namespace is offered only in Help mode, so its guide is too. */
export default definePackageResource((resources) => ({
  name: 'help-how-to-team',
  description:
    'Set up Team subagents in Help mode: create, edit or remove agent files, and choose models for every subagent or for one named agent, through the teamConfig namespace.',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-team/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-team/SKILL.md'),
}));
