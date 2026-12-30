import type { PoHeadlessResource } from '@agimon-ai/po-core/headless';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource(
  (resources) =>
    ({
      name: 'codemode-how-to-user-feedback',
      description: 'Ask structured questions once, keep working, and receive answers later as messages.',
      kind: 'skill' as const,
      pinned: true,
      path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-user-feedback/SKILL.md'),
      read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-user-feedback/SKILL.md'),
    }) satisfies PoHeadlessResource,
);
