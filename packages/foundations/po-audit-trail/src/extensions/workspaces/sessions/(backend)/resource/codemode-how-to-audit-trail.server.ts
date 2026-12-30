import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-audit-trail',
  description:
    'Check who last changed a file or Calendar event and who you can ask about it now through the read-only auditTrail namespace: history, latest editor, and live contact hints.',
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-audit-trail/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-audit-trail/SKILL.md'),
}));
