import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-network',
  description:
    'Message sessions on this host and on linked hosts through the network namespace: send, ask with a tracked reply, answer questions, keep the coordinator logbook, and choose the right inter-session route.',
  kind: 'skill' as const,
  pinned: true,
  relations: [
    { kind: 'references' as const, skill: 'codemode-how-to-intelligence' },
    { kind: 'references' as const, skill: 'codemode-how-to-blocker' },
  ],
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-network/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-network/SKILL.md'),
}));
