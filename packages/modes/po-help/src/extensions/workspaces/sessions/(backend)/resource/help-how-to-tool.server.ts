import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-tool',
  description:
    'Author direct Po tools with defineServerTool or defineTool, decouple code-mode contracts via @agimon-ai/po-core/codemode, apply single-owner model output trimming with boundToolText and forModel, keep safety caps separate, and verify with assertToolContract.',
  when: PO_HELP_WHEN,
  relations: [],
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-tool/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-tool/SKILL.md'),
}));
