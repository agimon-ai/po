import { defineMcpSkill, type PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { PO_PACKAGE_RESOURCE_SERVICE, type PoPackageResource } from '@agimon-ai/po-core/serverPlugin';

export default defineMcpSkill((context: PoMcpPluginContext) => ({
  name: 'help-how-to-config',
  guides: ['load_context'],
  description:
    'Configure Po runtime settings, source precedence, and typed session configuration. Use for config.yaml, the po/config scope service, immutable context snapshots, or shared selection transition state. Do not use for defining presets.yaml, domains.yaml, or profiles.yaml.',
  read: () =>
    Promise.resolve(
      context.services
        .get<PoPackageResource>(PO_PACKAGE_RESOURCE_SERVICE)
        ?.read(import.meta.url, 'src/prompts/help-how-to-config/SKILL.md') ?? '',
    ),
}));
