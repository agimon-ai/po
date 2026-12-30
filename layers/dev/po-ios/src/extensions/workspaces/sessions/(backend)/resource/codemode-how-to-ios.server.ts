import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-ios',
  description:
    'Run and drive iOS apps on leased simulators from a pool shared by every Po session. Use to install a simulator build, launch it, read and act on its accessibility tree, take screenshots or read its logs; release the device when done.',
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-ios/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-ios/SKILL.md'),
}));
