import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-modes',
  description:
    'Ask the person to turn on Help, Plan or Goal mode for this session through the modes namespace, or turn a mode off. Use when a task needs a capability an inactive mode provides.',
  // A code-mode guide: listed in the system prompt, outside the searchable catalog.
  pinned: true,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-modes/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-modes/SKILL.md'),
}));
