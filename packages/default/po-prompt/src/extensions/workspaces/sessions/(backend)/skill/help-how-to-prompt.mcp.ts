import { defineMcpSkill, type PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { PO_PACKAGE_RESOURCE_SERVICE, type PoPackageResource } from '@agimon-ai/po-core/serverPlugin';

export default defineMcpSkill((context: PoMcpPluginContext) => ({
  name: 'help-how-to-prompt',
  description: 'Use @agimon-ai/po-prompt: Staged recent prompts and saved prompt templates for Po',
  read: () =>
    Promise.resolve(
      context.services
        .get<PoPackageResource>(PO_PACKAGE_RESOURCE_SERVICE)
        ?.read(import.meta.url, 'src/prompts/help-how-to-prompt/SKILL.md') ?? '',
    ),
}));
