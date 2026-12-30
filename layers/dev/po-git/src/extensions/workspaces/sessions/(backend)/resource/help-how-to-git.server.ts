import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

const skillFile = 'src/prompts/help-how-to-git/SKILL.md';

export default definePackageResource((resources) => ({
  name: 'help-how-to-git',
  description:
    'Diagnose and configure po-git worktree sessions: sparse profiles, worktree setup, remote auth, refusal codes, orphan cleanup and Logsink evidence.',
  // Package maintenance guidance: searchable only while Help mode is active.
  when: PO_HELP_WHEN,
  kind: 'skill' as const,
  relations: [
    { kind: 'references', skill: 'codemode-how-to-git', evidence: 'declared' },
    { kind: 'references', skill: 'codemode-how-to-self-improve', evidence: 'declared' },
  ],
  path: resources.path(import.meta.url, skillFile),
  read: () => resources.read(import.meta.url, skillFile),
}));
