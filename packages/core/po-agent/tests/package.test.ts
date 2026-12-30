// Packed-shape checks on the built dist: run after `nx run @agimon-ai/po-agent:build`.
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import { describe, expect, it } from 'vitest';

const root = path.resolve(import.meta.dirname, '..');
const SUBPATHS = [
  '',
  '/env',
  '/images',
  '/modelFallback',
  '/sessionFiles',
  '/sessionFormat',
  '/testing',
  '/tokenCount',
  '/tokenEstimate',
] as const;

/** Runs in plain Node, outside Vitest's module graph, so require(esm) and import() meet one loader. */
const SINGLETON_PROBE = `
const { createRequire } = require('node:module');
const req = createRequire(process.cwd() + '/package.json');
(async () => {
  const result = {};
  for (const subpath of JSON.parse(process.argv[1])) {
    const specifier = '@agimon-ai/po-agent' + subpath;
    const required = req(specifier);
    const imported = await import(specifier);
    const names = Object.keys(imported).filter((name) => name !== 'default');
    result[subpath] = { count: names.length, split: names.filter((name) => required[name] !== imported[name]) };
  }
  process.stdout.write(JSON.stringify(result));
})().catch((error) => { process.stderr.write(String(error && error.code || error)); process.exit(1); });
`;

describe('@agimon-ai/po-agent package', () => {
  it('emits non-null content provenance for the runtime identity', () => {
    const identity = JSON.parse(fs.readFileSync(path.join(root, 'dist/po-runtime-identity.json'), 'utf8')) as Record<
      string,
      unknown
    >;
    for (const key of ['sourceRevision', 'manifestRevision', 'outputRevision'])
      expect(identity[key], key).toMatch(/^[a-f0-9]{32}$/);
  });

  it('keeps the standalone session format independent of Pi and the harness', () => {
    const forbidden = /@earendil-works\/pi-(?:coding-agent|agent-core)|@agimon-ai\/po-core/u;
    for (const file of [
      'package.json',
      'src/exports/sessionFormat.ts',
      'src/services/sessionFormat/index.ts',
      'src/services/sessionFormat/type.ts',
      'dist/sessionFormat.d.mts',
      'dist/services/sessionFormat/index.d.mts',
      'dist/services/sessionFormat/type.d.mts',
    ]) {
      expect(fs.readFileSync(path.join(root, file), 'utf8'), file).not.toMatch(forbidden);
    }
    const loaded = execFileSync(
      process.execPath,
      [
        '-e',
        `
      require('@agimon-ai/po-agent/sessionFormat');
      console.log(JSON.stringify(Object.keys(require.cache)));
    `,
      ],
      { cwd: root, encoding: 'utf8' },
    );
    expect(loaded).toContain('/sessionFormat.mjs');
    expect(loaded).not.toMatch(/services\/harness\/|pi-coding-agent|pi-agent-core|po-core/u);
  });

  it('shares one module instance between CommonJS require() and import() on every subpath', () => {
    const output = execFileSync(process.execPath, ['-e', SINGLETON_PROBE, JSON.stringify(SUBPATHS)], {
      cwd: root,
      encoding: 'utf8',
    });
    const result = JSON.parse(output) as Record<string, { count: number; split: string[] }>;
    for (const subpath of SUBPATHS) {
      expect(result[subpath]?.count, subpath).toBeGreaterThan(0);
      expect(result[subpath]?.split, subpath).toEqual([]);
    }
  });
});
