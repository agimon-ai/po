import { execFileSync } from 'node:child_process';
import path from 'node:path';

// Let pnpm interpret pnpm-workspace.yaml, including negative patterns.
export function workspaceManifests(cwd = path.resolve(import.meta.dirname, '../../../..')) {
  const rows = JSON.parse(
    execFileSync('pnpm', ['-r', 'list', '--depth', '-1', '--json'], { cwd, encoding: 'utf8' }),
  ) as { name: string; path: string; private?: boolean }[];
  return rows.filter((row) => row.path !== cwd);
}
