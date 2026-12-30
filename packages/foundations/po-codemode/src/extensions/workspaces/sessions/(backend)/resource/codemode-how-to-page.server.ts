import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-page',
  description:
    'Read or look at a public web page rendered in a remote browser. Use when a cloud session needs page text, links or a screenshot and the page namespace is listed.',
  pinned: true,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-page/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-page/SKILL.md'),
}));
