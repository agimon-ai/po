import { PO_HELP_WHEN } from '@agimon-ai/po-core/help';
import { definePackageResource } from '@agimon-ai/po-core/pluginAbi';

export default definePackageResource((resources) => ({
  name: 'help-how-to-db-migrations',
  description:
    'Scaffold a po/db migration for SQLite and PostgreSQL, author immutable SQL and verify the migration lock with pnpm db:check.',
  // Package maintenance guidance: searchable only while Help mode is active.
  when: PO_HELP_WHEN,
  relations: [
    { kind: 'requires' as const, skill: 'codemode-how-to-scaffold', evidence: 'declared' as const },
    { kind: 'references' as const, skill: 'codemode-how-to-brain', evidence: 'declared' as const },
  ],
  kind: 'skill' as const,
  path: resources.path(import.meta.url, 'src/prompts/help-how-to-db-migrations/SKILL.md'),
  read: () => resources.read(import.meta.url, 'src/prompts/help-how-to-db-migrations/SKILL.md'),
}));
