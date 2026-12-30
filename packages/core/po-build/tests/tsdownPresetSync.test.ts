import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, expect, it, vi } from 'vitest';

// The real readers run tsdown and node over dist. These stand-ins read what the
// web build has emitted so far, which is what the manifest sync really depends on.
vi.mock('../src/services/webMetadata', () => ({
  readWebMetadata: async (packageDir: string) => ({
    version: 1,
    slots: [],
    fills: fs.existsSync(path.join(packageDir, 'dist/extensions/web.mjs')) ? ['built'] : [],
    diagnostics: [],
  }),
}));
vi.mock('../src/services/serverContracts', () => ({ readServerContracts: async () => ({}) }));

const { poExtension } = await import('../src/services/tsdownPreset');

const created: string[] = [];
afterEach(() => {
  for (const directory of created.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

async function build(packageDir: string): Promise<void> {
  const configs = [poExtension({ packageDir })].flat();
  // Node finishes first, then the web build emits its bundle and finishes.
  for (const config of configs) {
    if (config.platform === 'browser' || config.platform === 'node') {
      const outDir = path.join(packageDir, config.outDir ?? 'dist', 'extensions');
      fs.mkdirSync(outDir, { recursive: true });
      fs.writeFileSync(path.join(outDir, config.platform === 'browser' ? 'web.mjs' : 'server.mjs'), 'export {};\n');
    }
    await config.hooks?.['build:done']();
  }
}

it('leaves package.json byte-identical on a second build', async () => {
  const packageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-tsdown-sync-'));
  created.push(packageDir);
  const files: Record<string, string> = {
    'package.json': '{"name":"demo","type":"module","exports":{"./package.json":"./package.json"}}',
    'src/exports/index.ts': 'export {};\n',
    'src/extensions/(backend)/tool/grep.server.ts': 'export default {};\n',
    'src/extensions/(frontend)/tool/grep.web.tsx': 'export default {};\n',
  };
  for (const [relative, contents] of Object.entries(files)) {
    fs.mkdirSync(path.dirname(path.join(packageDir, relative)), { recursive: true });
    fs.writeFileSync(path.join(packageDir, relative), contents);
  }

  await build(packageDir);
  const first = fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8');
  await build(packageDir);

  expect(first).toContain('"built"');
  expect(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')).toBe(first);
});
