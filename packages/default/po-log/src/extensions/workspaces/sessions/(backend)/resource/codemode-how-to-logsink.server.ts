import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-logsink',
  description:
    'Find out what went wrong and what it cost: captured failures, token usage, logs and traces. Use when debugging a tool or runtime error in this session, or when reviewing past sessions to improve a workflow.',
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-logsink/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-logsink/SKILL.md'),
}));
