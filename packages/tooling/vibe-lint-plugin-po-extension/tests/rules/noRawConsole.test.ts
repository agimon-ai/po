import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import {
  countRawConsoleCalls,
  createNoRawConsole,
  noRawConsole,
  noRawConsoleAllowlist,
} from '../../src/rules/noRawConsole.js';

const REPO_ROOT = path.resolve(import.meta.dirname, '../../../../..');

describe('no-raw-console', () => {
  let root: string;

  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-no-raw-console-'));
  });

  afterEach(() => {
    fs.rmSync(root, { recursive: true, force: true });
  });

  function write(relativePath: string, source: string): string {
    const filePath = path.join(root, relativePath);
    fs.mkdirSync(path.dirname(filePath), { recursive: true });
    fs.writeFileSync(filePath, source, 'utf8');
    return filePath;
  }

  it('flags raw console.* calls in runtime src files', () => {
    const file = write(
      'packages/core/po-demo/src/services/worker.ts',
      [
        'export function run() {',
        "  console.log('hello');",
        "  console.warn('careful');",
        "  globalThis.console.error('boom');",
        "  console['debug']('trace');",
        '}',
      ].join('\n'),
    );
    const result = noRawConsole.check?.(file, root);
    expect(result).toContain('Found 4 raw console.* call(s)');
    expect(result).toContain('lines: 2, 3, 4, 5');
  });

  it('ignores console mentions in comments, strings, and clean runtime files', () => {
    const file = write(
      'packages/core/po-demo/src/services/clean.ts',
      [
        '// console.log("commented out")',
        'export const hint = "use console.error only in sink adapters";',
        'export const value = 42;',
      ].join('\n'),
    );
    expect(noRawConsole.check?.(file, root)).toBeNull();
  });

  it('exempts CLI, bin, commands, presenter, help, tests, stories, and recursion-safe sink adapters', () => {
    const exemptPaths = [
      'packages/cli/po-demo/src/bin/cli.ts',
      'packages/cli/po-demo/src/commands/status.ts',
      'packages/cli/po-demo/src/cli.ts',
      'packages/cli/po-demo/src/cli/server/presenter.ts',
      'packages/cli/po-demo/src/cli/help.ts',
      'packages/core/po-demo/tests/demo.test.ts',
      'packages/core/po-demo/src/services/demo.test.ts',
      'packages/core/po-demo/src/components/Panel.stories.tsx',
      'packages/core/po-core/src/services/hostTelemetry/index.ts',
      'packages/clients/po-web/src/web/lib/clientLogger.ts',
      'packages/tooling/po-logsink/src/telemetry/core/index.ts',
    ];
    for (const rel of exemptPaths) {
      const file = write(rel, "console.error('allowed');\n");
      expect(noRawConsole.check?.(file, root), rel).toBeNull();
    }
  });

  it('enforces shrink-only ratchet counts and rejects stale zero-count entries', () => {
    const rule = createNoRawConsole({
      permanentExemptGlobs: noRawConsoleAllowlist.permanentExemptGlobs,
      shrinkOnly: {
        'packages/core/po-demo/src/services/legacy.ts': 2,
      },
    });
    const file = write('packages/core/po-demo/src/services/legacy.ts', "console.warn('one');\n");
    expect(rule.check?.(file, root)).toBeNull();

    write(
      'packages/core/po-demo/src/services/legacy.ts',
      "console.warn('one');\nconsole.warn('two');\nconsole.warn('three');\n",
    );
    expect(rule.check?.(file, root)).toContain('regressed');

    write('packages/core/po-demo/src/services/legacy.ts', 'export const clean = true;\n');
    expect(rule.check?.(file, root)).toContain('no longer uses raw console.*');
  });

  it('has no stale shrinkOnly entries in noRawConsoleAllowlist.json', () => {
    for (const [relativePath, allowedCount] of Object.entries(noRawConsoleAllowlist.shrinkOnly)) {
      const fullPath = path.resolve(REPO_ROOT, relativePath);
      expect(fs.existsSync(fullPath), `Missing allowlisted file: ${relativePath}`).toBe(true);
      const { count } = countRawConsoleCalls(fullPath, fs.readFileSync(fullPath, 'utf8'));
      expect(count, `Stale shrinkOnly entry (count === 0): ${relativePath}`).toBeGreaterThan(0);
      expect(count, `Regressed shrinkOnly entry: ${relativePath}`).toBeLessThanOrEqual(allowedCount);
    }
  });
});
