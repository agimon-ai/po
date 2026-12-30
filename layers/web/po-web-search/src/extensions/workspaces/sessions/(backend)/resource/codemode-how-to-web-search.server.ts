import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-web-search',
  description:
    'Get current, verifiable facts from the internet with cited sources. Use when an answer may have changed since training, is niche, high-stakes, or needs links, or when the person asks to look something up.',
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-web-search/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-web-search/SKILL.md'),
}));
