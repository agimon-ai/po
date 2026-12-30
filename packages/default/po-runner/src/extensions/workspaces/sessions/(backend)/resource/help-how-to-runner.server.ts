import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-runner',
  description:
    'Use Po Pi Runner to supervise shell commands, inspect durable logs, provide interactive input, and stop background runs.',
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  relations: [
    { kind: 'references' as const, skill: 'help-how-to-tool', evidence: 'declared' as const, conditional: true },
  ],
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-runner/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-runner/SKILL.md'),
}));
