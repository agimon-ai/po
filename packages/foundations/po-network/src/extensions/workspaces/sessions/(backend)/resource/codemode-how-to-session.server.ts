import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

const SKILL_PATH = 'src/prompts/codemode-how-to-session/SKILL.md';
export default definePackageResource((resources) => ({
  name: 'codemode-how-to-session',
  description:
    'List related sessions and start briefed independent work as a coordinator through the sessions namespace. Close finished children; no delete.',
  kind: 'skill' as const,
  pinned: true,
  relations: [
    { kind: 'references' as const, skill: 'codemode-how-to-profile-objectives' },
    { kind: 'references' as const, skill: 'codemode-how-to-intelligence' },
    { kind: 'references' as const, skill: 'codemode-how-to-blocker' },
  ],
  path: resources.path(import.meta.url, SKILL_PATH),
  read: () => resources.read(import.meta.url, SKILL_PATH),
}));
