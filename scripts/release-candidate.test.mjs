import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

import {
  planManifestTagRefs,
  prepareCandidateBundle,
  sha256Hex,
  sha512Integrity,
  tarballFindings,
  verifyAntiRollback,
  verifyCandidateBundle,
  verifyProducerRunAndArtifact,
} from './release-candidate.mjs';

function makeTarball(cwd, files) {
  const stage = fs.mkdtempSync(path.join(os.tmpdir(), 'po-tgz-stage-'));
  const outPath = path.join(cwd, `pkg-${Math.random().toString(16).slice(2)}.tgz`);
  try {
    for (const [rel, content] of Object.entries(files)) {
      const full = path.join(stage, rel);
      fs.mkdirSync(path.dirname(full), { recursive: true });
      fs.writeFileSync(full, content);
    }
    execFileSync('tar', ['-czf', outPath, '-C', stage, 'package'], { stdio: ['ignore', 'pipe', 'pipe'] });
    return fs.readFileSync(outPath);
  } finally {
    fs.rmSync(stage, { recursive: true, force: true });
    fs.rmSync(outPath, { force: true });
  }
}

const sample = { name: 'sample', version: '1.0.0' };

void test('tarball gate checks manifest identity, visibility, registry and entry files', () => {
  const files = new Map();
  assert.deepEqual(tarballFindings(files), ['missing package/package.json']);
  files.set('package/package.json', Buffer.from('not JSON'));
  assert.deepEqual(tarballFindings(files), ['invalid package/package.json']);
  const pkg = { ...sample, main: './index.js', types: 'index.d.ts', bin: { sample: 'cli.js' } };
  files.set('package/package.json', Buffer.from(JSON.stringify(pkg)));
  files.set('package/index.js', Buffer.from('export {};'));
  files.set('package/index.d.ts', Buffer.alloc(0));
  assert.deepEqual(tarballFindings(files), ['missing or empty package/index.d.ts', 'missing or empty package/cli.js']);
  files.set('package/index.d.ts', Buffer.from('export {};'));
  files.set('package/cli.js', Buffer.from('export {};'));
  assert.deepEqual(tarballFindings(files, sample.name, sample.version), []);
  const publishConfig = { registry: 'https://registry.npmjs.org.invalid' };
  files.set('package/package.json', Buffer.from(JSON.stringify({ ...pkg, private: true, publishConfig })));
  assert.deepEqual(tarballFindings(files, 'other', '2.0.0'), [
    'package/package.json: unexpected package name',
    'package/package.json: unexpected package version',
    'package/package.json: private package',
    'package/package.json: non-public publish registry',
  ]);
});

void test('native gate requires both Tailcat slices and scans binary payloads without exemptions', () => {
  const native = { ...sample, name: '@agimon-ai/po-native' };
  const files = new Map([['package/package.json', Buffer.from(JSON.stringify(native))]]);
  const framework = 'package/modules/po-tailcat/ios/CTailcat.xcframework/';
  const device = framework + 'ios-arm64/libtailcat.a';
  const simulator = framework + 'ios-arm64_x86_64-simulator/libtailcat.a';
  const missing = tarballFindings(files);
  for (const rel of [device, simulator, 'package/generated/richAssets.json', 'package/app.config.ts']) {
    assert.ok(missing.includes('missing or empty ' + rel));
  }
  for (const issue of missing) files.set(issue.slice('missing or empty '.length), Buffer.from('fixture'));
  assert.deepEqual(tarballFindings(files), []);
  files.set(device, Buffer.from('\0sk-ssh-ed25519-cert-v01@openssh.com\0'));
  files.set(simulator, Buffer.from('\0sk-' + 'a'.repeat(30)));
  files.set('package/View.stories.tsx', Buffer.alloc(0));
  files.set('package/android/build/index.class', Buffer.alloc(0));
  files.set('package/.env.production', Buffer.alloc(0));
  assert.deepEqual(tarballFindings(files), [
    simulator + ': credential',
    'package/View.stories.tsx: native story',
    'package/android/build/index.class: build output',
    'package/.env.production: credential file',
  ]);
});

void test('tarball gate distinguishes bundled literals from leaks in the same bytes', () => {
  const files = new Map([['package/package.json', Buffer.from(JSON.stringify(sample))]]);
  // Split so Gitleaks does not read these fixtures as a key.
  const header = '-----BEGIN ' + 'PRIVATE KEY-----';
  const literals = [
    '%ssk-ssh-ed25519-cert-v01@openssh.comssh:',
    '%qsk-ecdsa-sha2-nistp256-cert-v01@openssh.combufio:',
    '--mask-image-linear-from-color',
    '--xy-minimap-mask-background-color-default',
    'task-reset-reminders-after-navigation',
    'task-detail-description-input',
    'flask-conical-offromSnapshot',
    'add-task-altLucideScissorsLineDashedIconative',
    'asterisk-square-arrow-right-enterStates',
    'ask-dismissedActionativeDashboard',
    'npm_config_min_release_age',
    'npm_config_workspaces_update',
    'pnpm_useBottomSheetContentContainerStyleTs2.__closure',
    `pkcs8.indexOf("${header}") !== 0`,
    '"/home/po"',
    '"/home/po/.pi/agent"',
    '"/home/user/.local"',
    '"/home/user/po-host-artifacts"',
    '"/home/web_user"',
    "PO_HOME='$STATE_ROOT/home/.po'",
  ].join('\0');
  const scan = (extra) => {
    files.set('package/data', Buffer.from('\0' + literals + extra));
    return tarballFindings(files);
  };
  assert.deepEqual(scan(''), []);
  for (const token of [
    'sk-ssh-ed25519-cert-v01@other',
    'sk-ecdsa-sha2-nistp256-cert-v01',
    'sk-image-linear-from-color',
    'npm_config_min_release_age_more',
    'npm_' + 'x'.repeat(36),
    'flask-conical-offromSnapshot' + 'sk-' + 'x'.repeat(30),
    'pnpm_useBottomSheetContentContainerStyleTs2' + 'npm_' + 'x'.repeat(36),
    'task-' + 'a'.repeat(30),
  ]) {
    assert.deepEqual(scan(token), ['package/data: credential']);
  }
  for (const key of ['-----BEGIN OPENSSH PRIVATE KEY-----\n', `pkcs8.indexOf("${header}\\nMII`]) {
    assert.deepEqual(scan(key), ['package/data: private key']);
  }
  for (const path of [
    '/home/po/work',
    '/home/user/.local/keys',
    '/home/web_user/src',
    '/home/po-dev/',
    '/home/.po',
    '/Users/user',
    'C:\\Users\\po',
  ]) {
    assert.deepEqual(scan(path), ['package/data: home path']);
  }
});

void test('check-tarballs rejects a planted source map path and verification rejects the same hashed bytes', (t) => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-gate-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const filename = 'sample.tgz';
  const file = path.join(dir, filename);
  const files = { 'package/package.json': JSON.stringify(sample) };
  const check = () =>
    execFileSync(process.execPath, [path.join(import.meta.dirname, 'release-candidate.mjs'), 'check-tarballs', file], {
      stdio: 'pipe',
    });
  fs.writeFileSync(file, makeTarball(dir, files));
  check();
  const planted = '/Users/planted-user/work/index.ts';
  const bytes = makeTarball(dir, { ...files, 'package/index.js.map': JSON.stringify({ sources: [planted] }) });
  fs.writeFileSync(file, bytes);
  assert.throws(check, (error) => {
    assert.equal(error.status, 1);
    assert.match(error.stderr.toString(), /package\/index.js.map: home path/);
    assert.ok(!error.stderr.includes(planted));
    return true;
  });
  const sha = 'a'.repeat(40);
  fs.writeFileSync(path.join(dir, 'source.tar'), 'fixture');
  const manifest = {
    releaseCommitSha: sha,
    sourceArchiveSha256: sha256Hex('fixture'),
    packages: [{ ...sample, filename, source: 'registry', expectedTagSha: sha, sha512: sha512Integrity(bytes) }],
  };
  fs.writeFileSync(path.join(dir, 'candidate-manifest.json'), JSON.stringify(manifest));
  assert.throws(() => verifyCandidateBundle({ bundleDir: dir, requireCatalog: false }), /index.js.map: home path/);
});

function initFixtureRepo() {
  const cwd = fs.mkdtempSync(path.join(os.tmpdir(), 'po-candidate-repo-'));
  const git = (...args) =>
    execFileSync('git', args, { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  git('init');
  git('config', 'user.name', 'Release test');
  git('config', 'user.email', 'release@example.test');
  const writePkg = (relDir, manifest, code) => {
    const dir = path.join(cwd, relDir);
    fs.mkdirSync(dir, { recursive: true });
    fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify(manifest, null, 2));
    fs.writeFileSync(path.join(dir, 'index.js'), code);
    return dir;
  };
  // Add, remove, then restore the package so its manifest history has a deletion commit
  // before the commit that records the published version.
  writePkg('packages/unchanged', { name: '@agimon-ai/unchanged', version: '0.0.9' }, 'export const value = 0;\n');
  git('add', '.');
  git('commit', '-m', 'add unchanged package');
  git('rm', '-r', '-q', 'packages/unchanged');
  git('commit', '-m', 'remove unchanged package');
  const unchangedDir = writePkg(
    'packages/unchanged',
    { name: '@agimon-ai/unchanged', version: '0.1.0' },
    'export const value = 1;\n',
  );
  git('add', '.');
  git('commit', '-m', 'historical unchanged package');
  const historicalSha = git('rev-parse', 'HEAD');

  const changedDir = writePkg(
    'packages/new-pkg',
    { name: '@agimon-ai/new-pkg', version: '0.2.0' },
    'export const value = 2;\n',
  );
  git('add', '.');
  git('commit', '-m', 'add new-pkg 0.2.0');
  const releaseSha = git('rev-parse', 'HEAD');
  return { cwd, git, unchangedDir, changedDir, historicalSha, releaseSha };
}

void test('changed HTTP 200 package fails closed during prepareCandidateBundle', async () => {
  const repo = initFixtureRepo();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-candidate-out-'));
  try {
    const registryTgz = makeTarball(outDir, {
      'package/package.json': JSON.stringify({ name: '@agimon-ai/unchanged', version: '0.1.0' }, null, 2),
      'package/index.js': 'export const value = 999;\n',
    });
    const registryIntegrity = sha512Integrity(registryTgz);
    const execImpl = (cmd, args, opts) => {
      if (cmd === 'pnpm' && args[0] === 'pack') {
        const dest = args[args.indexOf('--out') + 1];
        const pkgDir = opts.cwd;
        const tgz = makeTarball(outDir, {
          'package/package.json': fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'),
          'package/index.js': fs.readFileSync(path.join(pkgDir, 'index.js'), 'utf8'),
        });
        fs.writeFileSync(dest, tgz);
        return '';
      }
      return execFileSync(cmd, args, opts);
    };
    const fetchImpl = async (url) => {
      if (url.endsWith('/@agimon-ai/unchanged/0.1.0')) {
        return new Response(
          JSON.stringify({
            dist: { tarball: 'https://registry.test/unchanged-0.1.0.tgz', integrity: registryIntegrity },
          }),
          { status: 200 },
        );
      }
      if (url === 'https://registry.test/unchanged-0.1.0.tgz') {
        return new Response(registryTgz, { status: 200 });
      }
      return new Response(null, { status: 404 });
    };

    await assert.rejects(
      () =>
        prepareCandidateBundle({
          cwd: repo.cwd,
          outDir,
          registry: 'https://registry.test',
          releaseCommitSha: repo.releaseSha,
          remoteTagsMap: new Map([['@agimon-ai/unchanged@0.1.0', repo.historicalSha]]),
          fetchImpl,
          execImpl,
          packages: [{ directory: repo.unchangedDir, manifest: { name: '@agimon-ai/unchanged', version: '0.1.0' } }],
          writeCatalog: false,
        }),
      /already exists on npm with different content/,
    );
  } finally {
    fs.rmSync(repo.cwd, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

void test('mixed release preserves historical tags while tagging new packages at releaseCommitSha and rejects remote tag SHA drift', async () => {
  const repo = initFixtureRepo();
  const outDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-candidate-mixed-'));
  try {
    const unchangedTgz = makeTarball(outDir, {
      'package/package.json': fs.readFileSync(path.join(repo.unchangedDir, 'package.json'), 'utf8'),
      'package/index.js': fs.readFileSync(path.join(repo.unchangedDir, 'index.js'), 'utf8'),
    });
    const unchangedIntegrity = sha512Integrity(unchangedTgz);
    const execImpl = (cmd, args, opts) => {
      if (cmd === 'pnpm' && args[0] === 'pack') {
        const dest = args[args.indexOf('--out') + 1];
        const pkgDir = opts.cwd;
        const tgz = makeTarball(outDir, {
          'package/package.json': fs.readFileSync(path.join(pkgDir, 'package.json'), 'utf8'),
          'package/index.js': fs.readFileSync(path.join(pkgDir, 'index.js'), 'utf8'),
        });
        fs.writeFileSync(dest, tgz);
        return '';
      }
      return execFileSync(cmd, args, opts);
    };
    const fetchImpl = async (url) => {
      if (url.endsWith('/@agimon-ai/unchanged/0.1.0')) {
        return new Response(
          JSON.stringify({
            dist: { tarball: 'https://registry.test/unchanged-0.1.0.tgz', integrity: unchangedIntegrity },
          }),
          { status: 200 },
        );
      }
      if (url === 'https://registry.test/unchanged-0.1.0.tgz') {
        return new Response(unchangedTgz, { status: 200 });
      }
      return new Response(null, { status: 404 });
    };

    const { manifest, manifestSha256 } = await prepareCandidateBundle({
      cwd: repo.cwd,
      outDir,
      registry: 'https://registry.test',
      releaseCommitSha: repo.releaseSha,
      remoteTagsMap: new Map(),
      fetchImpl,
      execImpl,
      packages: [
        { directory: repo.unchangedDir, manifest: { name: '@agimon-ai/unchanged', version: '0.1.0' } },
        { directory: repo.changedDir, manifest: { name: '@agimon-ai/new-pkg', version: '0.2.0' } },
      ],
      writeCatalog: false,
    });

    const unchangedEntry = manifest.packages.find((p) => p.name === '@agimon-ai/unchanged');
    const newEntry = manifest.packages.find((p) => p.name === '@agimon-ai/new-pkg');
    assert.equal(unchangedEntry.source, 'registry');
    assert.equal(unchangedEntry.expectedTagSha, repo.historicalSha);
    assert.equal(newEntry.source, 'candidate');
    assert.equal(newEntry.expectedTagSha, repo.releaseSha);

    // Retry verification on frozen releaseCommitSha works without repacking; mismatched SHA is rejected.
    const verified = verifyCandidateBundle({
      bundleDir: outDir,
      expectedCommitSha: repo.releaseSha,
      expectedManifestSha256: manifestSha256,
      requireCatalog: false,
    });
    assert.equal(verified.manifestSha256, manifestSha256);
    assert.throws(
      () =>
        verifyCandidateBundle({
          bundleDir: outDir,
          expectedCommitSha: repo.historicalSha,
          expectedManifestSha256: manifestSha256,
          requireCatalog: false,
        }),
      /releaseCommitSha mismatch/,
    );

    // Tag planning preserves historical SHA and tags new package at releaseCommitSha.
    const refs = planManifestTagRefs({ manifest, remoteTagsMap: new Map() });
    assert.deepEqual(refs, [
      `${repo.releaseSha}:refs/tags/@agimon-ai/new-pkg@0.2.0`,
      `${repo.historicalSha}:refs/tags/@agimon-ai/unchanged@0.1.0`,
    ]);

    // Existing remote tag matching historical SHA is skipped; drifted remote SHA throws.
    assert.deepEqual(
      planManifestTagRefs({
        manifest,
        remoteTagsMap: new Map([['@agimon-ai/unchanged@0.1.0', repo.historicalSha]]),
      }),
      [`${repo.releaseSha}:refs/tags/@agimon-ai/new-pkg@0.2.0`],
    );
    assert.throws(
      () =>
        planManifestTagRefs({
          manifest,
          remoteTagsMap: new Map([['@agimon-ai/unchanged@0.1.0', 'f'.repeat(40)]]),
        }),
      /refusing to overwrite or ignore drift/,
    );
  } finally {
    fs.rmSync(repo.cwd, { recursive: true, force: true });
    fs.rmSync(outDir, { recursive: true, force: true });
  }
});

void test('anti-rollback guard rejects candidate versions behind current alpha or latest dist-tags', async () => {
  const manifest = {
    packages: [{ name: '@agimon-ai/po-cli', version: '0.0.2-alpha.10' }],
  };
  await verifyAntiRollback({
    manifest,
    getDistTags: async () => ({ alpha: '0.0.2-alpha.9', latest: '0.0.2-alpha.10' }),
  });
  await assert.rejects(
    () =>
      verifyAntiRollback({
        manifest,
        getDistTags: async () => ({ alpha: '0.0.2-alpha.11', latest: '0.0.2-alpha.9' }),
      }),
    /Anti-rollback guard rejected/,
  );
  await assert.rejects(
    () =>
      verifyAntiRollback({
        manifest,
        getDistTags: async () => ({ alpha: '0.0.2-alpha.10', latest: '0.0.2' }),
      }),
    /Anti-rollback guard rejected/,
  );
});

void test('producer run and artifact verification rejects failed runs, expired artifacts, and head_sha mismatches', async () => {
  const headSha = 'a'.repeat(40);
  const digest = `sha256:${sha256Hex(Buffer.from('bundle'))}`;
  const makeApi =
    ({ run = {}, job = {}, artifact = {} } = {}) =>
    async (url) => {
      if (url.endsWith('/runs/123')) {
        return new Response(
          JSON.stringify({
            id: 123,
            repository: { full_name: 'agimon-ai/po' },
            path: '.github/workflows/release-prepare.yml',
            head_sha: headSha,
            status: 'completed',
            conclusion: 'success',
            ...run,
          }),
          { status: 200 },
        );
      }
      if (url.includes('/jobs')) {
        return new Response(
          JSON.stringify({
            jobs: [{ name: 'prepare-candidate', status: 'completed', conclusion: 'success', ...job }],
          }),
          { status: 200 },
        );
      }
      if (url.includes('/artifacts')) {
        return new Response(
          JSON.stringify({
            artifacts: [{ id: 456, expired: false, digest, ...artifact }],
          }),
          { status: 200 },
        );
      }
      return new Response(null, { status: 404 });
    };

  const baseInput = {
    repository: 'agimon-ai/po',
    runId: '123',
    expectedWorkflowPath: '.github/workflows/release-prepare.yml',
    expectedHeadSha: headSha,
    expectedArtifactId: '456',
    expectedArtifactDigest: digest,
  };

  // Valid completed run succeeds, and can be retried after main advances on refs/tags/release/<id>.
  const ok = await verifyProducerRunAndArtifact({ ...baseInput, apiFetch: makeApi() });
  assert.equal(ok.artifact.id, 456);

  // Failed prepare run rejected.
  await assert.rejects(
    () => verifyProducerRunAndArtifact({ ...baseInput, apiFetch: makeApi({ run: { conclusion: 'failure' } }) }),
    /not successful/,
  );

  // Failed prepare-candidate job rejected.
  await assert.rejects(
    () => verifyProducerRunAndArtifact({ ...baseInput, apiFetch: makeApi({ job: { conclusion: 'cancelled' } }) }),
    /prepare-candidate/,
  );

  // Expired artifact rejected.
  await assert.rejects(
    () => verifyProducerRunAndArtifact({ ...baseInput, apiFetch: makeApi({ artifact: { expired: true } }) }),
    /is expired/,
  );

  // Mismatched head_sha rejected.
  await assert.rejects(
    () => verifyProducerRunAndArtifact({ ...baseInput, expectedHeadSha: 'b'.repeat(40), apiFetch: makeApi() }),
    /head_sha/,
  );
});
