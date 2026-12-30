import { defineMcpSkill, type PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { PO_PACKAGE_RESOURCE_SERVICE, type PoPackageResource } from '@agimon-ai/po-core/serverPlugin';

export default defineMcpSkill((context: PoMcpPluginContext) => ({
  name: 'help-how-to-runner',
  description:
    'Use Po Pi Runner to supervise shell commands, inspect durable logs, provide interactive input, and stop background runs.',
  read: () =>
    Promise.resolve(
      context.services
        .get<PoPackageResource>(PO_PACKAGE_RESOURCE_SERVICE)
        ?.read(import.meta.url, 'src/prompts/help-how-to-runner/SKILL.md') ?? '',
    ),
}));
