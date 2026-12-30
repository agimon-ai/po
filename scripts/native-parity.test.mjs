import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { test } from 'node:test';

function inventory(strict = false) {
  const result = spawnSync(
    process.execPath,
    ['scripts/audit-workspace.mjs', '--native-parity', ...(strict ? ['--strict'] : [])],
    { encoding: 'utf8' },
  );
  assert.equal(result.error, undefined);
  return { status: result.status, report: JSON.parse(result.stdout) };
}

test('native inventory distinguishes declarations from verified parity and strict mode rejects gaps', () => {
  const { status, report } = inventory();
  assert.equal(status, 0);
  assert.equal(report.verification, 'source-only');
  const entries = report.packages.flatMap((record) => record.contributions);
  assert.ok(entries.length > 0);
  assert.equal(report.summary.web, entries.length);
  assert.equal(report.summary.nativeDeclarations, entries.filter((entry) => entry.native !== null).length);
  assert.equal(report.summary.missing, entries.filter((entry) => entry.native === null).length);
  assert.ok(entries.every((entry) => entry.behavioralAcceptance === 'unverified'));
  assert.ok(entries.every((entry) => !entry.web.includes('/_') && !entry.web.includes('.stories.')));
  const strict = inventory(true);
  assert.deepEqual(strict.report, report);
  assert.equal(strict.status, report.summary.missing > 0 ? 1 : 0);
});
