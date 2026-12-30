import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-preset',
  description:
    "Configure Po default packages, layers, extensions, hook groups, and named presets. Use when creating or editing ~/.po/presets.yaml or a repository's .po/presets.yaml, choosing a default preset, or diagnosing which behavior a preset activates.",
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-preset/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-preset/SKILL.md'),
}));
