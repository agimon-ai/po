import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-workflow',
  description:
    'Author, scaffold, validate, steer live steps, rewind failed runs (restartFrom), and repair Po workflow graphs in Help mode.',
  kind: 'skill' as const,
  pinned: false,
  when: PO_HELP_WHEN,
  relations: [
    { kind: 'references' as const, skill: 'codemode-how-to-workflow' },
    { kind: 'references' as const, skill: 'help-how-to-workflow-settings' },
    { kind: 'references' as const, skill: 'codemode-how-to-logsink' },
  ],
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-workflow/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-workflow/SKILL.md'),
}));
