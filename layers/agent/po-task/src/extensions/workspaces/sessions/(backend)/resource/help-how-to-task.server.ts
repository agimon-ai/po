import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-task',
  description:
    'Diagnose and repair the task list in Help mode: a stuck or failed delegation, a quarantined store, missing reminders or wakes, and task telemetry in logsink.',
  // Package maintenance guidance: searchable only while Help mode is active.
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  relations: [
    { kind: 'references' as const, skill: 'codemode-how-to-task' },
    { kind: 'references' as const, skill: 'codemode-how-to-team' },
    { kind: 'references' as const, skill: 'codemode-how-to-logsink' },
    { kind: 'references' as const, skill: 'help-how-to-wake' },
    { kind: 'references' as const, skill: 'help-how-to-profile' },
  ],
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-task/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-task/SKILL.md'),
}));
