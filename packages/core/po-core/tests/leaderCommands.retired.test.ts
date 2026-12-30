import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

import { RETIRED_COMMANDS } from '../src/systems/main/adapters/headlessSessionHost';

const REPO_ROOT = fileURLToPath(new URL('../../../../', import.meta.url));
const COMMAND_LITERAL = /command:\s*['"`]([^'"`\s]+)/gu;

function leaderBindingFiles(): string[] {
  const files: string[] = [];
  for (const top of ['packages', 'layers']) {
    for (const group of fs.readdirSync(path.join(REPO_ROOT, top), { withFileTypes: true })) {
      if (!group.isDirectory()) continue;
      for (const pkg of fs.readdirSync(path.join(REPO_ROOT, top, group.name), { withFileTypes: true })) {
        const src = path.join(REPO_ROOT, top, group.name, pkg.name, 'src');
        if (!pkg.isDirectory() || !fs.existsSync(src)) continue;
        for (const file of fs.readdirSync(src, { recursive: true, encoding: 'utf8' })) {
          if (file.endsWith('.web.ts') && file.split(path.sep).includes('leader')) files.push(path.join(src, file));
        }
      }
    }
  }
  return files;
}

describe('leader bindings', () => {
  it('never send a retired slash command', () => {
    const files = leaderBindingFiles();
    expect(files.length).toBeGreaterThan(0);
    const stale = files.flatMap((file) =>
      [...fs.readFileSync(file, 'utf8').matchAll(COMMAND_LITERAL)]
        .filter((match) => Object.hasOwn(RETIRED_COMMANDS, match[1] ?? ''))
        .map((match) => `${path.relative(REPO_ROOT, file)}: ${match[1]}`),
    );
    expect(stale).toEqual([]);
  });
});
