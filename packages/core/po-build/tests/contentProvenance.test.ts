import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, expect, it } from 'vitest';

import { writeContentProvenance } from '../src/services/contentProvenance';

const roots: string[] = [];
afterEach(() => {
  for (const root of roots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

it('emits versioned universal source and output bindings without digesting its own artifact', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-provenance-'));
  roots.push(root);
  fs.mkdirSync(path.join(root, 'src'), { recursive: true });
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ files: ['dist'], dependencies: { other: 'workspace:*' } }),
  );
  fs.writeFileSync(path.join(root, 'src/index.ts'), 'export default 1;');
  fs.writeFileSync(path.join(root, 'src/index.edge.ts'), 'export default 2;');
  fs.writeFileSync(path.join(root, 'dist/index.mjs'), 'export default 1;');
  fs.writeFileSync(path.join(root, 'dist/index.d.mts'), 'export default 1;');
  writeContentProvenance(root);
  const file = path.join(root, 'dist/po-runtime-identity.json');
  const before = fs.readFileSync(file, 'utf8');
  const artifact = JSON.parse(before);
  expect(artifact.version).toBe(1);
  expect(artifact.sourceFiles).toEqual(['package.json', 'src/index.edge.ts', 'src/index.ts']);
  expect(artifact.outputFiles).toEqual(['dist/index.mjs']);
  const hash = createHash('sha256')
    .update('dist/index.mjs\0')
    .update('export default 1;')
    .update('\0')
    .digest('hex')
    .slice(0, 32);
  expect(artifact.outputRevision).toBe(hash);
  writeContentProvenance(root);
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
  // Publication may rewrite workspace ranges without rewriting any implementation bytes.
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({ files: ['dist'], dependencies: { other: '1.0.0' } }),
  );
  writeContentProvenance(root);
  expect(fs.readFileSync(file, 'utf8')).toBe(before);
});

it('records native platform workspace ranges without shipping the workspace protocol', () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'po-provenance-'));
  roots.push(root);
  const native = '@agimon-ai/po-runner-rmux-darwin-arm64';
  fs.mkdirSync(path.join(root, 'node_modules', native), { recursive: true });
  fs.writeFileSync(path.join(root, 'node_modules', native, 'package.json'), JSON.stringify({ version: '1.2.3' }));
  fs.mkdirSync(path.join(root, 'dist'), { recursive: true });
  fs.writeFileSync(
    path.join(root, 'package.json'),
    JSON.stringify({
      files: ['dist'],
      optionalDependencies: { [native]: 'workspace:*', '@agimon-ai/po-runner-rtk-linux-x64': '1.0.0' },
    }),
  );
  fs.writeFileSync(path.join(root, 'dist/index.mjs'), 'export default 1;');
  writeContentProvenance(root);
  const text = fs.readFileSync(path.join(root, 'dist/po-runtime-identity.json'), 'utf8');
  expect(text).not.toContain('workspace:');
  expect(JSON.parse(text).platformRequirements).toEqual({
    [native]: { workspaceRange: '*', published: '1.2.3' },
    '@agimon-ai/po-runner-rtk-linux-x64': { published: '1.0.0' },
  });
});
