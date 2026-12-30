import * as fs from 'node:fs';
import * as path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../src');
// Runtime imports only: `import type` is erased before the native bundler sees it.
const IMPORT = /^(?:import|export)(?!\s+type\b)[^'"]*?from\s+'([^']+)'/gm;

function sourceFiles(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = path.join(directory, entry.name);
    return entry.isDirectory() ? sourceFiles(full) : /\.tsx?$/.test(entry.name) ? [full] : [];
  });
}

function resolveRelative(from: string, specifier: string): string | undefined {
  const base = path.resolve(path.dirname(from), specifier);
  return [base, `${base}.ts`, `${base}.tsx`, path.join(base, 'index.ts')].find(
    (candidate) => fs.existsSync(candidate) && fs.statSync(candidate).isFile(),
  );
}

// The native composition rejects a bare import outside po-core/native; po-core/web is the one that slips in.
describe('native entries', () => {
  it('never reach @agimon-ai/po-core/web through their relative imports', () => {
    const entries = sourceFiles(SRC).filter((file) => /\.native\.tsx?$/.test(file) && !file.includes('.stories.'));
    const offenders = new Set<string>();
    const seen = new Set<string>();
    const queue = [...entries];
    while (queue.length > 0) {
      const file = queue.pop()!;
      if (seen.has(file)) continue;
      seen.add(file);
      for (const [, specifier] of fs.readFileSync(file, 'utf8').matchAll(IMPORT)) {
        if (specifier === '@agimon-ai/po-core/web') offenders.add(path.relative(SRC, file));
        const next = specifier?.startsWith('.') ? resolveRelative(file, specifier) : undefined;
        if (next) queue.push(next);
      }
    }
    expect(entries.length).toBeGreaterThan(0);
    expect([...offenders]).toEqual([]);
  });
});

it('does not request any overview transcript and leaves retained thread rendering in the thread panel', () => {
  const source = fs.readFileSync(
    new URL(
      '../../src/extensions/workspaces/sessions/(frontend)/_components/SubagentsPanel.native.tsx',
      import.meta.url,
    ),
    'utf8',
  );
  const overview = source.slice(
    source.indexOf('export function SubagentsPanel'),
    source.indexOf('function AgentCatalog'),
  );
  expect(overview).not.toContain('renderThread');
  expect(source).toContain('renderChildConversation(');
  expect(source).toContain('{renderThread(runId)}');
  expect(overview).not.toContain('setInterval');
});
