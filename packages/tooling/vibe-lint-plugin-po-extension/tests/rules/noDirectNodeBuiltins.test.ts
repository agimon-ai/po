import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { noDirectNodeBuiltins } from '../../src/rules/noDirectNodeBuiltins.js';

describe('no-direct-node-builtins', () => {
  let root: string;
  beforeEach(() => {
    root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-builtins-'));
  });
  afterEach(() => fs.rmSync(root, { recursive: true, force: true }));

  function check(source: string, relative = 'src/service.ts', name = '@agimon-ai/po-demo') {
    fs.writeFileSync(path.join(root, 'package.json'), JSON.stringify({ name }));
    const file = path.join(root, relative);
    fs.mkdirSync(path.dirname(file), { recursive: true });
    fs.writeFileSync(file, source);
    return noDirectNodeBuiltins.check?.(file, root);
  }

  it.each([
    ['node:fs', 'PO_FS_CONTRACT'],
    ['fs/promises', 'createStandardFileSystem'],
    ['node:path', 'Path.Path'],
    ['path', 'Path.Path'],
    ['path/win32', 'Path.Path'],
    ['node:child_process', 'PO_SHELL_CONTRACT'],
    ['node:crypto', 'Digest.Digest'],
    ['node:os', 'HostRuntime.homeDirectory'],
    ['worker_threads', 'Effect DI'],
    ['sqlite', 'Effect DI'],
    ['node:future', 'Effect DI'],
  ])('rejects %s with actionable replacement guidance', (specifier, expectedGuidance) => {
    const message = check(`import '${specifier}';`);
    expect(message).toContain(specifier);
    expect(message).toContain(expectedGuidance);
  });
  it('checks all runtime references, including mixed imports', () => {
    expect(
      check(
        `import { type Stats, readFile } from 'fs'; export * from 'url'; import('crypto', {}); require('net'); import http = require('http');`,
      ),
    ).toContain('crypto, fs, http, net, url');
  });
  it('ignores erased types and unrelated packages', () => {
    expect(
      check(
        `import type {Stats} from 'fs'; import { type PathLike } from 'node:fs'; export {type Agent} from 'http'; import type os = require('os'); import 'path-browserify';`,
      ),
    ).toBeNull();
  });
  it.each([
    'tests/file.ts',
    'src/file.test.tsx',
    'vitest.config.ts',
    'src/testing/file.ts',
    'src/bin/file.ts',
    'src/service/sync.ts',
    'src/file.d.ts',
  ])('exempts %s', (file) => {
    expect(check("import 'fs';", file)).toBeNull();
  });
  it.each(['po-host-node', 'po-build', 'vibe-lint-plugin-example'])('exempts %s', (name) => {
    expect(check("import 'fs';", 'src/main.ts', `@agimon-ai/${name}`)).toBeNull();
  });
  it.each(['index.ts', 'runtime.ts', 'src/web/file.ts'])('checks bare imports in %s', (file) => {
    expect(check("import 'path';", file)).toContain('Path.Path');
  });
  it.each(['ts', 'tsx'])('enforces the portable subset in .edge.%s', (ext) => {
    const file = 'src/main.edge.' + ext;
    expect(check("import 'crypto'; import 'node:dns/promises';", file)).toBeNull();
    expect(check("import 'dns'; import 'node:path/posix';", file)).toContain('dns, node:path/posix');
    expect(check("import 'fs';", 'src/main.ts')).toBeNull();
  });
  it('checks reachable sync.ts through runtime imports and ignores erased edges', () => {
    const shim = 'src/io/sync.ts';
    check("export type {T} from './src/io/sync.js';", 'entry.edge.tsx');
    expect(check("import 'fs';", shim)).toBeNull();
    check("import('./src/io/sync.js');", 'entry.edge.tsx');
    expect(check("import 'fs';", shim)).toContain('fs');
  });
  it('exempts the base, not its edge replacement', () => {
    expect(check("import 'fs';", 'src/service.edge.ts')).toContain('fs');
    expect(check("import 'fs';")).toBeNull();
  });
});
