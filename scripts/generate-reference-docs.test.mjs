import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { buildReferenceDocs, checkReferenceDocs, writeReferenceDocs } from './generate-reference-docs.mjs';

function makeFixtureRoot() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-ref-docs-'));
  fs.mkdirSync(path.join(dir, 'packages/core/po-sample/src/db'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'packages/cli/po-cloudflare/src/composition'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'packages/core/po-sample/package.json'),
    JSON.stringify({ name: '@agimon-ai/po-sample', license: 'MIT' }),
  );
  fs.writeFileSync(path.join(dir, 'packages/core/po-sample/SKILL.md'), '# Sample skill\n');
  fs.writeFileSync(
    path.join(dir, 'packages/core/po-sample/src/db/migrations.lock.json'),
    JSON.stringify({ dialects: { sqlite: [], postgres: [] } }),
  );
  fs.writeFileSync(
    path.join(dir, 'packages/cli/po-cloudflare/src/composition/parityPolicy.ts'),
    "export const EXCLUDED = ['@agimon-ai/po-sandbox'];\n",
  );
  return dir;
}

test('buildReferenceDocs is byte-identical across repeated runs', () => {
  const root = makeFixtureRoot();
  try {
    const first = buildReferenceDocs(root);
    const second = buildReferenceDocs(root);
    assert.deepEqual(first, second);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('ignored build output does not change the docs', () => {
  const root = makeFixtureRoot();
  try {
    const before = buildReferenceDocs(root);
    for (const folder of ['generated', 'dist', '.po-package-abc']) {
      const dir = path.join(root, 'packages/core/po-sample', folder);
      fs.mkdirSync(dir);
      fs.writeFileSync(path.join(dir, 'client.native.ts'), '');
      fs.writeFileSync(path.join(dir, 'client.test.ts'), '');
    }
    assert.deepEqual(buildReferenceDocs(root), before);
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
test('checkReferenceDocs passes after write and fails deterministically on parityPolicy drift', () => {
  const root = makeFixtureRoot();
  try {
    writeReferenceDocs(root);
    assert.equal(checkReferenceDocs(root).ok, true);

    fs.writeFileSync(
      path.join(root, 'packages/cli/po-cloudflare/src/composition/parityPolicy.ts'),
      "export const EXCLUDED = ['@agimon-ai/po-sandbox', '@agimon-ai/po-lint'];\n",
    );
    const check = checkReferenceDocs(root);
    assert.equal(check.ok, false);
    assert.ok(check.drifted.some((d) => d.path === 'docs/reference/capabilities.md'));
    assert.ok(check.drifted.some((d) => d.path === 'docs/reference/platforms.md'));
  } finally {
    fs.rmSync(root, { recursive: true, force: true });
  }
});
