import { globSync, readFileSync } from 'node:fs';
import { basename, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { expect, it } from 'vitest';

const root = fileURLToPath(new URL('../../../../..', import.meta.url));

/**
 * Direct tools still migrating to the output convention. Waves 1 to 3 of the tool-output plan remove entries as
 * each tool gains an assertToolContract suite; the list must end empty. A covered tool left here fails the test.
 */
const PENDING = new Set<string>([
  'po-mcp/mcp_test_server',
  'po-runner/bash',
  'po-approval/approval-escalate',
  'po-approval/approval-withdraw',
  'po-artifact/artifacts-move-to-space',
  'po-author/describe-author-tools',
  'po-author/open-authoring-file',
  'po-author/use-author-tools',
  'po-codemode/discover',
  'po-codemode/exec_cancel',
  'po-codemode/exec',
  'po-codemode/run_script',
  'po-network/set-decision-boundary',
  'po-help/help_status',
]);

interface RoutedTool {
  readonly id: string;
  readonly pkg: string;
  readonly dir: string;
  readonly base: string;
  readonly names: readonly string[];
}

function routedTools(): RoutedTool[] {
  const files = globSync(
    ['packages/*/*/src/extensions/**/tool/*.server.ts', 'layers/*/*/src/extensions/**/tool/*.server.ts'],
    {
      cwd: root,
    },
  );
  return files.map((file) => {
    const parts = file.split('/');
    const pkg = parts[2]!;
    const base = basename(file, '.server.ts');
    const source = readFileSync(join(root, file), 'utf8');
    const declared = Array.from(source.matchAll(/\bname:\s*['"]([\w-]+)['"]/gu), (match) => match[1]!);
    const routeName = base.replace(/^\d+-/u, '');
    return {
      id: pkg + '/' + base,
      pkg,
      dir: join(root, parts.slice(0, 3).join('/')),
      base,
      names: [...new Set([routeName, routeName.replaceAll('-', '_'), ...declared])],
    };
  });
}

function covered(tool: RoutedTool): boolean {
  for (const file of globSync('tests/**/*.test.ts', { cwd: tool.dir })) {
    const test = readFileSync(join(tool.dir, file), 'utf8');
    if (!/\bassertToolContract\s*\(/u.test(test)) continue;
    const blocks = test.split(/^\s*(?:it|test)(?:\.\w+)?\s*\(/mu);
    for (const block of blocks) {
      if (!/\bassertToolContract\s*\(/u.test(block)) continue;
      if (block.includes('tool/' + tool.base + '.server')) return true;
      if (tool.names.some((name) => block.includes("'" + name + "'") || block.includes('"' + name + '"'))) return true;
    }
    // A single-tool suite may build the tool in a shared fixture outside the it() block.
    if (
      tool.names.some((name) => test.includes("'" + name + "'") || test.includes('"' + name + '"')) &&
      blocks.length > 1
    )
      if (blocks.slice(1).some((block) => /\bassertToolContract\s*\(/u.test(block))) return true;
  }
  return false;
}

it('pairs every routed direct tool with an assertToolContract suite', () => {
  const tools = routedTools();
  expect(tools.length).toBeGreaterThan(40);
  const ids = new Set(tools.map((tool) => tool.id));
  const missing: string[] = [];
  const stale: string[] = [];
  for (const tool of tools) {
    const ok = covered(tool);
    if (!ok && !PENDING.has(tool.id)) missing.push(tool.id + ': add an assertToolContract suite');
    if (ok && PENDING.has(tool.id)) stale.push(tool.id + ': covered, remove it from PENDING');
  }
  const unknown = [...PENDING].filter((id) => !ids.has(id));
  expect(missing).toEqual([]);
  expect(stale).toEqual([]);
  expect(unknown).toEqual([]);
});
