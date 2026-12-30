import { defineMcpSkill, type PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';
import { PO_PACKAGE_RESOURCE_SERVICE, type PoPackageResource } from '@agimon-ai/po-core/serverPlugin';

export default defineMcpSkill((context: PoMcpPluginContext) => ({
  name: 'help-how-to-preset',
  description:
    "Configure Po default packages, layers, extensions, hook groups, and named presets. Use when creating or editing ~/.po/presets.yaml or a repository's .po/presets.yaml, choosing a default preset, or diagnosing which behavior a preset activates.",
  read: () =>
    Promise.resolve(
      context.services
        .get<PoPackageResource>(PO_PACKAGE_RESOURCE_SERVICE)
        ?.read(import.meta.url, 'src/prompts/help-how-to-preset/SKILL.md') ?? '',
    ),
}));
