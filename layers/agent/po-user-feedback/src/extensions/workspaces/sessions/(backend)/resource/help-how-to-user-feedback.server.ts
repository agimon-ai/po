import type { PoHeadlessResource } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource(
  (resources) =>
    ({
      name: 'help-how-to-user-feedback',
      description: 'Use structured questions to resolve ambiguous requirements in native Po sessions.',
      when: PO_HELP_WHEN,
      kind: 'skill' as const,
      path: resources.path(import.meta.url, 'src/prompts/help-how-to-user-feedback/SKILL.md'),
      read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-user-feedback/SKILL.md'),
    }) satisfies PoHeadlessResource,
);
