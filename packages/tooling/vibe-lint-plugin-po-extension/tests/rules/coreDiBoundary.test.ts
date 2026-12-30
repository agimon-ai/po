import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, describe, expect, it } from 'vitest';

import { coreDiBoundary } from '../../src/rules/coreDiBoundary.js';

const ROOT = path.resolve(import.meta.dirname, '../../../../..');
const CORE_FILE = 'packages/core/po-core/src/services/example/index.ts';

const roots: string[] = [];
function fixture(source: string, relative = CORE_FILE) {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'core-di-boundary-'));
  roots.push(root);
  const file = path.join(root, relative);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, source);
  return file;
}
const check = (file: string) => coreDiBoundary.check?.(file, '/');
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('core DI boundary', () => {
  it.each([
    ["import 'path';", "'path'"],
    ["module.require('node:crypto');", "'node:crypto'"],
    ["process['env']", 'process'],
    ['process.pid', 'process.pid'],
    ['const {arch} = process;', 'process'],
    ['globalThis.process?.argv', 'process'],
    ['const {Buffer: B} = globalThis;', 'Buffer'],
    ...['Buffer', '__dirname', '__filename', 'global', 'setImmediate', 'clearImmediate'].map((name) => [
      'void ' + name,
      name,
    ]),
    ["import fs from 'node:fs';", "'node:fs'"],
    ["import { readFile } from 'fs/promises';", "'fs/promises'"],
    ["import * as os from 'os';", "'os'"],
    ["import 'node:child_process';", "'node:child_process'"],
    ["import { DatabaseSync } from 'node:sqlite';", "'node:sqlite'"],
    ["export { createServer } from 'node:net';", "'node:net'"],
    ["import process from 'node:process';", "'node:process'"],
    ["import { createNodePlatform } from '@agimon-ai/po-host-node';", "'@agimon-ai/po-host-node'"],
    ["const fs = await import('node:fs');", "'node:fs'"],
    ["const os = require('os');", "'os'"],
    ["import { type Stats, statSync } from 'node:fs';", "'node:fs'"],
    ['const home = process.env.HOME;', 'process.env'],
    ['const cwd = process.cwd();', 'process.cwd'],
    ["const mac = process.platform === 'darwin';", 'process.platform'],
  ])('rejects %s', (source, finding) => {
    const message = check(fixture(source));
    expect(message).toContain(finding);
    if (finding.includes('fs')) expect(message).toContain('PO_FS_CONTRACT');
    if (finding.includes('child_process')) expect(message).toContain('PO_SHELL_CONTRACT');
    if (finding === "'os'" || finding === "'node:process'") expect(message).toContain('HostRuntime.homeDirectory');
  });

  it('allows wholly type-only imports and a shadowed process binding', () => {
    const source = [
      "import type { Stats } from 'node:fs';",
      "import { type Dirent } from 'node:fs';",
      "export type { NodePlatform } from '@agimon-ai/po-host-node';",
      "import type { ParsedPath } from 'node:path';",
      'export function read(process: { env: Record<string, string> }) { return process.env.HOME; }',
      'export function other() { const process = { cwd: () => "/" }; return process.cwd(); }',
      "const mention = 'process.env is never read here';",
    ].join('\n');
    expect(check(fixture(source))).toBeNull();
  });

  it('ignores po-build, tests and packages outside core', () => {
    const source = "import fs from 'node:fs';";
    for (const file of [
      'packages/core/po-build/src/services/tsdownPreset/index.ts',
      'packages/core/po-core/tests/unit/example.test.ts',
      'packages/hosts/po-host-node/src/services/example/index.ts',
      'packages/core/po-core/src/types/node.d.ts',
    ])
      expect(check(fixture(source, file)), file).toBeNull();
  });

  it('rejects unstable Effect primitives in po-di and po-core while allowing stable Effect primitives', () => {
    const diFile = 'packages/core/po-di/src/services/example/index.ts';
    for (const source of [
      "import { LayerMap } from 'effect';",
      "import { LayerRef } from 'effect/LayerRef';",
      "import { PartitionedSemaphore } from 'effect';",
      "import { PartitionedSemaphore } from 'effect/unstable/PartitionedSemaphore';",
    ])
      expect(check(fixture(source, diFile))).toContain('unstable Effect primitive');
    expect(check(fixture("import { LayerMap } from 'effect';"))).toContain('unstable Effect primitive');
    expect(check(fixture("import { LayerRef } from 'effect/LayerRef';"))).toContain('unstable Effect primitive');
    expect(
      check(fixture("import { Effect, TxRef, TxHashMap, Semaphore, RcRef, RcMap, Layer } from 'effect';", diFile)),
    ).toBeNull();
    expect(check(fixture("import { PartitionedSemaphore } from 'effect';"))).toBeNull();
  });
});

describe('core DI boundary ratchet on this repository', () => {
  it('reports no non-allowlisted violation in core source', { timeout: 30000 }, () => {
    const failures: string[] = [];
    for (const packageName of fs.readdirSync(path.join(ROOT, 'packages/core'))) {
      const source = path.join(ROOT, 'packages/core', packageName, 'src');
      if (!fs.existsSync(source)) continue;
      for (const entry of fs.readdirSync(source, { recursive: true, encoding: 'utf8' })) {
        const file = path.join(source, entry);
        const result = fs.statSync(file).isFile() ? check(file) : null;
        if (result) failures.push(`${path.relative(ROOT, file)}: ${result}`);
      }
    }
    expect(failures).toEqual([]);
  });
});
