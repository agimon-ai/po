import { globSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { expect, it } from 'vitest';

const root = resolve(import.meta.dirname, '../../../..');
const scopes = [
  'packages/cli/po-cloudflare',
  'packages/core/{po-persist,po-agent}',
  'packages/foundations/{po-db,po-blocker,po-network,po-wake,po-approval,po-session-mcp}',
  'layers/automation/{po-calendar,po-workflow}',
  'layers/platform/po-auth-server',
  'internal/apps/cloud',
  'internal/apps/cloud/packages/*',
];

it('requires named insert columns for tables extended by migrations', () => {
  const files = globSync(
    scopes.map((scope) => scope + '/src/**/*.{ts,js,sql}'),
    { cwd: root },
  );
  const extended = new Set(['po_fs_entries', 'cloud_role_transitions', 'calendar_queue_requests']);
  const inserts: { table: string; location: string }[] = [];
  for (const file of files) {
    const source = readFileSync(resolve(root, file), 'utf8');
    const sql = source.replace(/[`"[\]]/g, '').toLowerCase();
    for (const match of sql.matchAll(/\balter\s+table\s+(\w+)\s+add\b/g)) extended.add(match[1]);
    const positional = /\b(?:insert(?:\s+or\s+\w+)?|replace)\s+into\s+(?:\w+\.)?(\w+)\s+(?:values|select)\b/g;
    for (const match of sql.matchAll(positional)) {
      inserts.push({ table: match[1], location: file + ':' + sql.slice(0, match.index).split('\n').length });
    }
  }
  expect(extended.has('identity_outbox')).toBe(true);
  expect(inserts.filter(({ table }) => extended.has(table))).toEqual([]);
});
