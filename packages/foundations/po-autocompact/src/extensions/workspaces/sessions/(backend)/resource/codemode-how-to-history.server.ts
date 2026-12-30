import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-history',
  description:
    'Recover earlier subagent results, plan outputs and turns with the history namespace instead of exploring again after compaction.',
  pinned: true,
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-history/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-history/SKILL.md'),
}));
