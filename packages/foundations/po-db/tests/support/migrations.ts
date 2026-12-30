import { createHash } from 'node:crypto';

import { sanitizePluginDbPrefix } from '@agimon-ai/po-contract/db';

export function bundle(...steps: string[][]) {
  const migrations = steps.map((statements, i) => ({
    name: 'step ' + (i + 1),
    version: i + 1,
    statements,
    checksum: createHash('sha256').update(statements.join('\0')).digest('hex'),
  }));
  return { sqlite: migrations, postgres: structuredClone(migrations) };
}

export function source(ownerPackage: string, statement?: string, required = true) {
  const prefix = sanitizePluginDbPrefix(ownerPackage);
  return {
    ownerPackage,
    required,
    contributions: [
      { prefix, ownerPackage, migrations: bundle([statement ?? 'CREATE TABLE ' + prefix + '_items(id TEXT)']) },
    ],
  };
}
