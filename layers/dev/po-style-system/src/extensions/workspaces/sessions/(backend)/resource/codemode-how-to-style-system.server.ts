import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

const skillFile = 'src/prompts/codemode-how-to-style-system/SKILL.md';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-style-system',
  description:
    'Build UI from the existing design system instead of inventing it: find shared components and tokens, render story previews, and check design evidence. Use before and during any visual UI work.',
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, skillFile),
  read: () => resources.read(import.meta.url, skillFile),
}));
