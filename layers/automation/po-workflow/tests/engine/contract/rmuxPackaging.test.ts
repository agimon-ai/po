import { spawnSync } from 'node:child_process';
import { readFileSync, readdirSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';

import { describe, expect, it } from 'vitest';

const packageRoot = join(dirname(fileURLToPath(import.meta.url)), '..', '..', '..');
const distRoot = join(packageRoot, 'dist');

function builtJavaScript(): string {
  return readdirSync(distRoot)
    .filter((name) => name.endsWith('.cjs') || name.endsWith('.mjs'))
    .map((name) => readFileSync(join(distRoot, name), 'utf8'))
    .join('\n');
}

describe('RMUX packaging', () => {
  it('does not expose the removed native terminal addons to consumers', () => {
    const output = builtJavaScript();
    expect(output).not.toContain('node-pty');
    expect(output).not.toContain('@xterm/headless');
  });

  it('loads the CommonJS root without requiring the ESM-only RMUX SDK', () => {
    const result = spawnSync(process.execPath, ['-e', "require('./dist/index.cjs')"], {
      cwd: packageRoot,
      encoding: 'utf8',
    });
    expect(result.status, result.stderr).toBe(0);
  });
});
