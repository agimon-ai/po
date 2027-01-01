import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-team',
  description:
    'Use @agimon-ai/po-team: queue team messages by default, start, steer only when urgent, and stop subagents, message team members, await inline runs, and inspect native team members and tracked runs in this session (not peer sessions).',
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-team/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-team/SKILL.md'),
}));
