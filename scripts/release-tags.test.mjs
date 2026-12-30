import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import { planReleaseTags, publishedVersions } from './heal-release-tags.mjs';

test('tags published versions missing from origin without moving existing tags', () => {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'po-release-tags-'));
  const git = (...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const release = (version, description = '') => {
    fs.mkdirSync(path.join(cwd, 'pkg'), { recursive: true });
    fs.writeFileSync(path.join(cwd, 'pkg/package.json'), JSON.stringify({ name: '@scope/pkg', version, description }));
    git('add', '.');
    git('commit', '-m', `release ${version}`);
    return git('rev-parse', 'HEAD');
  };
  try {
    git('init');
    git('config', 'user.name', 'Release test');
    git('config', 'user.email', 'release@example.test');
    release('1.0.0');
    const second = release('1.0.1');
    release('1.0.1', 'a later edit keeps the version'); // The first recording commit wins.
    release('1.0.2');
    git('tag', '@scope/pkg@1.0.2', second); // A stale local tag is pushed as is, never moved.

    const plan = planReleaseTags({
      cwd,
      published: new Map([['@scope/pkg', ['1.0.0', '1.0.1', '1.0.2', '9.9.9']]]),
      remoteTags: new Set(['@scope/pkg@1.0.0']),
    });

    assert.deepEqual(plan.create, [['@scope/pkg@1.0.1', second]]);
    assert.deepEqual(plan.push, ['@scope/pkg@1.0.2', '@scope/pkg@1.0.1']);
    assert.deepEqual(plan.unresolved, ['@scope/pkg@9.9.9']);
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('release workflow tags only current versions at HEAD and preserves remote tags on retry', () => {
  const workflow = fs.readFileSync(new URL('../.github/workflows/release-publish.yml', import.meta.url), 'utf8');
  const step = workflow.split('      - name: Tag the published versions\n')[1].split('\n      - name:')[0];
  const script = step.split('        run: |\n')[1].replace(/^          /gm, '');
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'po-release-workflow-'));
  const git = (...args) => execFileSync('git', args, { cwd, encoding: 'utf8', stdio: 'pipe' }).trim();
  const run = () => execFileSync('bash', ['-c', script], { cwd, encoding: 'utf8', stdio: 'pipe' });
  try {
    git('init');
    git('config', 'user.name', 'Release test');
    git('config', 'user.email', 'release@example.test');
    git('init', '--bare', 'origin.git');
    git('remote', 'add', 'origin', path.join(cwd, 'origin.git'));
    git('commit', '--allow-empty', '-m', 'old release');
    const old = git('rev-parse', 'HEAD');
    git('tag', '@scope/existing@1.0.0');
    git('push', 'origin', 'refs/tags/@scope/existing@1.0.0');
    git('tag', '@scope/pkg@1.0.0');
    git('tag', '@scope/pkg@0.9.0');
    git('commit', '--allow-empty', '-m', 'current release');
    const head = git('rev-parse', 'HEAD');
    fs.mkdirSync(path.join(cwd, 'scripts'));
    fs.writeFileSync(
      path.join(cwd, 'scripts/list-packages.mjs'),
      'console.log("@scope/pkg\\t1.0.0\\n@scope/existing\\t1.0.0");',
    );
    run();
    const remote = git('ls-remote', '--refs', '--tags', 'origin');
    assert.equal(remote, `${old}\trefs/tags/@scope/existing@1.0.0\n${head}\trefs/tags/@scope/pkg@1.0.0`);
    assert.match(run(), /Every release version is already tagged/);
    assert.equal(git('ls-remote', '--refs', '--tags', 'origin'), remote);
    git('remote', 'set-url', 'origin', path.join(cwd, 'missing.git'));
    assert.throws(run); // Remote lookup errors must not be treated as absent tags.
  } finally {
    fs.rmSync(cwd, { recursive: true, force: true });
  }
});

test('publishedVersions returns empty array only on E404 and rethrows registry/transport errors', () => {
  const e404 = Object.assign(new Error('npm E404'), {
    stdout: JSON.stringify({ error: { code: 'E404', summary: '404 Not Found' } }),
    stderr: '',
  });
  assert.deepEqual(
    publishedVersions('@scope/unpublished', () => {
      throw e404;
    }),
    [],
  );

  const e503 = Object.assign(new Error('npm E503'), {
    stdout: JSON.stringify({ error: { code: 'E503', summary: 'Service Unavailable' } }),
    stderr: '',
  });
  assert.throws(
    () =>
      publishedVersions('@scope/pkg', () => {
        throw e503;
      }),
    /E503/,
  );

  assert.throws(
    () =>
      publishedVersions('@scope/pkg', () => {
        throw new Error('ENOTFOUND registry.npmjs.org');
      }),
    /ENOTFOUND/,
  );
});
