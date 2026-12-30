import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'codemode-how-to-calendar-admin',
  description:
    "Inspect and change this host's Calendar events through the calendarAdmin namespace. Writes always ask the host owner.",
  kind: 'skill' as const,
  pinned: true,
  path: resources.path(import.meta.url, 'src/prompts/codemode-how-to-calendar-admin/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/codemode-how-to-calendar-admin/SKILL.md'),
}));
