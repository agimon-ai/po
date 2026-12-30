// @scaffold-generated
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-browse',
  description:
    'See and operate real web pages, including sites where the person is already signed in. Use to check a rendered UI, fill forms, or read JS-rendered or login-only pages that search and plain fetch cannot reach.',
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-browse/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-browse/SKILL.md'),
}));
