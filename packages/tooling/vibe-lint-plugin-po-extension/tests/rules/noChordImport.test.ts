import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { noChordImport } from '../../src/rules/noChordImport.js';

const roots: string[] = [];
function fixture(source: string, relative = 'packages/clients/po-web/src/app.ts') {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'no-chord-import-'));
  roots.push(root);
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
  return file;
}
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('no chord import', () => {
  it.each([
    ["import { createHost } from '@earendil-works/chord';", '@earendil-works/chord'],
    ["import type { Link } from '@earendil-works/chord/next';", '@earendil-works/chord/next'],
    ["export { method } from '@earendil-works/chord';", '@earendil-works/chord'],
    ["type Host = import('@earendil-works/chord').Host;", '@earendil-works/chord'],
    ["const chord = await import('@earendil-works/chord/node');", '@earendil-works/chord/node'],
    ["const chord = require('@earendil-works/chord');", '@earendil-works/chord'],
    ["import chord = require('@earendil-works/chord/web');", '@earendil-works/chord/web'],
    ["import { BACKGROUND_CONTEXT } from '@earendil-works/chord/context';", '@earendil-works/chord/context'],
    ["import { applySqliteMigrations } from '@earendil-works/chord/sqlite';", '@earendil-works/chord/sqlite'],
  ])('rejects %s', (source, specifier) => {
    expect(noChordImport.check?.(fixture(source), '/')).toContain(specifier);
  });

  it('rejects Chord in every package, including the former adapter, agent and driver paths', () => {
    const source = "import { copyJson } from '@earendil-works/chord/json';";
    for (const file of [
      'packages/core/po-transport/src/services/chordAdapter/index.ts',
      'packages/core/po-agent/src/services/session/index.ts',
      'packages/core/po-persist/src/services/sqliteNode/index.ts',
      'packages/cli/po-cli/scripts/smoke.mjs',
    ])
      expect(noChordImport.check?.(fixture(source, file), '/'), file).not.toBeNull();
  });

  it('allows plain strings and po-contract imports', () => {
    const source = [
      "import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';",
      "const external = ['@earendil-works/chord'];",
    ].join('\n');
    expect(noChordImport.check?.(fixture(source), '/')).toBeNull();
  });
});
