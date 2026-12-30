import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

const skillFile = 'src/prompts/codemode-how-to-runner/SKILL.md';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-runner',
  description:
    'Inspect supervised shell commands and sequential command groups, read saved logs, provide interactive input, and stop unused work through the runner namespace in code mode.',
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, skillFile),
  read: () => resources.read(import.meta.url, skillFile),
}));
