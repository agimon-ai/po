import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { breakingChanges, check, diffManifests, findPins, latest, setVersion } from './earendil-deps.mjs';

function repository() {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'earendil-deps-'));
  const write = (file, text) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  write('package.json', JSON.stringify({ devDependencies: { '@earendil-works/pi-coding-agent': '1.5.0' } }, null, 2));
  write(
    'packages/a/package.json',
    JSON.stringify({ dependencies: { '@earendil-works/pi-ai': '1.5.0', '@earendil-works/pi-tui': '^1.0.0' } }, null, 2),
  );
  write(
    'pnpm-workspace.yaml',
    'patchedDependencies:\n  "@earendil-works/pi-coding-agent@1.5.0": patches/@earendil-works__pi-coding-agent@1.5.0.patch\n',
  );
  write('patches/@earendil-works__pi-coding-agent@1.5.0.patch', 'diff\n');
  write(
    'packages/a/tests/shape.test.ts',
    [
      "const pi = '@earendil-works/pi-coding-agent';",
      "expect(manifest.peerDependencies?.[pi]).toBe('1.5.0');",
      "const fixture = { '@earendil-works/pi-tui': '0.84.0' }; // earendil-deps-ignore",
    ].join('\n'),
  );
  execFileSync('git', ['init', '-q'], { cwd: root });
  return root;
}

test('check passes when every pin matches and fails when one differs', () => {
  const root = repository();
  assert.deepEqual(check(root), []);
  const file = path.join(root, 'packages/a/package.json');
  fs.writeFileSync(file, fs.readFileSync(file, 'utf8').replace('"1.5.0"', '"1.4.9"'));
  assert.deepEqual(
    check(root).map((pin) => [pin.file, pin.name, pin.version]),
    [['packages/a/package.json', 'pi-ai', '1.4.9']],
  );
});

test('ranges and marked fixtures are not pins', () => {
  const versions = findPins(repository()).map((pin) => pin.version);
  assert.ok(!versions.includes('^1.0.0'));
  assert.ok(!versions.includes('0.84.0'));
});

test('set rewrites every pin and the patch name, and a second run changes nothing', () => {
  const root = repository();
  assert.equal(setVersion(root, '1.5.1').length, 5);
  assert.deepEqual(setVersion(root, '1.5.1'), []);
  assert.ok(fs.existsSync(path.join(root, 'patches/@earendil-works__pi-coding-agent@1.5.1.patch')));
  assert.match(
    fs.readFileSync(path.join(root, 'pnpm-workspace.yaml'), 'utf8'),
    /pi-coding-agent@1\.5\.1": patches\/@earendil-works__pi-coding-agent@1\.5\.1/u,
  );
  assert.match(fs.readFileSync(path.join(root, 'packages/a/tests/shape.test.ts'), 'utf8'), /'0\.84\.0'/u);
  assert.deepEqual(
    findPins(root).filter((pin) => pin.version !== '1.5.1'),
    [],
  );
});

test('a removed export is reported', () => {
  const diff = diffManifests(
    { exports: { '.': './a.js', './next': './next.js' }, peerDependencies: {} },
    { exports: { '.': './a.js', './web': './web.js' }, peerDependencies: { react: '19.3.0' } },
  );
  assert.deepEqual(diff.removedExports, ['./next']);
  assert.deepEqual(diff.addedExports, ['./web']);
  assert.deepEqual(diff.peerDependencies, ['react: (none) -> 19.3.0']);
});

test('a failed npm request is a problem', async () => {
  const fetcher = async () => new Response('down', { status: 503 });
  const { problems } = await latest(repository(), { fetcher });
  assert.ok(problems.some((problem) => problem.includes('npm request failed')));
});

test('a newer release is a problem, and nothing newer is not', async () => {
  const packument = (newest) => ({
    'dist-tags': { latest: newest },
    versions: { '1.5.0': {}, [newest]: { dist: { tarball: 'x' } } },
  });
  const answer = (newest) => async (url) =>
    url === 'x' ? new Response('gone', { status: 404 }) : Response.json(packument(newest));
  assert.deepEqual((await latest(repository(), { fetcher: answer('1.5.0') })).problems, []);
  const { problems } = await latest(repository(), { fetcher: answer('1.6.0') });
  assert.ok(problems.some((problem) => problem.includes('1.6.0 is newer than 1.5.0')));
});

test('breaking changes come only from entries newer than the pin', () => {
  const changelog =
    '# Changelog\n\n## 1.5.1\n\n### Breaking Changes\n\n- Root is v2.\n\n### Fixed\n\n- x\n\n## 1.5.0\n\n### Breaking Changes\n\n- Old.\n';
  assert.deepEqual(breakingChanges(changelog, '1.5.0'), ['1.5.1:\n- Root is v2.']);
});
