import assert from 'node:assert/strict';
import test from 'node:test';

import { classify, shards } from './quality-plan.mjs';

test('workflow removal and documentation need no workspace build', () => {
  assert.equal(
    classify(['.github/dependabot.yml', '.github/workflows/earendil-latest.yml', '.github/workflows/main-failure.yml']),
    'light',
  );
  assert.equal(classify(['docs/guide/using-po.md']), 'light');
});
test('known projects use Nx and uncertain changes run everything', () => {
  assert.equal(classify(['README.md', 'layers/automation/po-calendar/src/index.ts']), 'affected');
  for (const paths of [
    [],
    ['pnpm-lock.yaml'],
    ['packages/foo/missing/src/index.ts'],
    ['README.md', 'scripts/quality-plan.mjs'],
  ])
    assert.equal(classify(paths), 'full');
});
test('schedule every package once except the two complementary worker shards', () => {
  const worker = '@agimon-ai/po-cloudflare';
  const names = [
    '@agimon-ai/po-web',
    '@agimon-ai/po-cli',
    worker,
    ...Array.from({ length: 80 }, (_, i) => '@agimon-ai/example-' + i),
  ];
  const jobs = shards(names);
  assert.ok(jobs.length <= 10);
  assert.deepEqual(jobs.flatMap((job) => job.projects.split(',')).sort(), [...names, worker].sort());
  assert.deepEqual(
    jobs
      .filter((job) => job.projects === worker)
      .map((job) => job.name)
      .sort(),
    ['cloudflare-1', 'cloudflare-2'],
  );
  assert.deepEqual(shards([]), []);
  assert.equal(shards(['@agimon-ai/po-calendar']).length, 1);
});
