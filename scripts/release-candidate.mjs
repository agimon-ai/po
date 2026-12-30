// Frozen-commit candidate release preparation, verification, producer-run check, anti-rollback, and tag planning.
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

import { listPublicPackages } from './list-packages.mjs';
import { archiveFilename, writePackageCatalog } from './po-package-catalog.mjs';

const COMMIT_SHA = /^[a-f0-9]{40}$/u;
const SHA256_HEX = /^[a-f0-9]{64}$/u;
const SEMVER_PATTERN = /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/u;

export function sha256Hex(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function sha512Integrity(bytes) {
  return `sha512-${createHash('sha512').update(bytes).digest('base64')}`;
}

export function compareSemver(left, right) {
  const parse = (value) => {
    const match = SEMVER_PATTERN.exec(String(value));
    if (!match) throw new Error(`Invalid SemVer version: ${String(value)}`);
    return {
      core: [BigInt(match[1]), BigInt(match[2]), BigInt(match[3])],
      pre: match[4] ? match[4].split('.') : [],
    };
  };
  const a = parse(left);
  const b = parse(right);
  for (let i = 0; i < 3; i += 1) {
    if (a.core[i] !== b.core[i]) return a.core[i] > b.core[i] ? 1 : -1;
  }
  if (!a.pre.length || !b.pre.length) {
    return a.pre.length === b.pre.length ? 0 : a.pre.length ? -1 : 1;
  }
  const len = Math.max(a.pre.length, b.pre.length);
  for (let i = 0; i < len; i += 1) {
    const x = a.pre[i];
    const y = b.pre[i];
    if (x === undefined || y === undefined) return x === undefined ? -1 : 1;
    if (x === y) continue;
    const numX = /^\d+$/u.test(x);
    const numY = /^\d+$/u.test(y);
    if (numX && numY) return BigInt(x) > BigInt(y) ? 1 : -1;
    if (numX !== numY) return numX ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

function collectRelativeFiles(rootDir, prefix = '') {
  const results = [];
  for (const entry of fs.readdirSync(path.join(rootDir, prefix), { withFileTypes: true })) {
    const rel = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) results.push(...collectRelativeFiles(rootDir, rel));
    else if (entry.isFile()) results.push(rel);
    else throw new Error('Unsupported tarball entry: ' + rel);
  }
  return results.sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
}

export function unpackTarballToMap(tgzPath) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-tarball-cmp-'));
  try {
    execFileSync('tar', ['-xzf', tgzPath, '-C', dir], { stdio: ['ignore', 'pipe', 'pipe'] });
    const files = new Map();
    for (const rel of collectRelativeFiles(dir)) {
      files.set(rel, fs.readFileSync(path.join(dir, rel)));
    }
    return files;
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

// Check each prefix independently: Go and Hermes concatenate strings without delimiters.
function hasCredential(text) {
  const prefixes =
    /(?:AKIA|ASIA)(?=[A-Z0-9]{16})|(?:gh[pousr]_|github_pat_|npm_|sk-)(?=[\w-]{20})|_authToken\s*=\s*[\w-]{12}/gu;
  for (const { index, 0: prefix } of text.matchAll(prefixes)) {
    if (prefix === 'npm_') {
      if (/^npm_config_(?:min_release_age|workspaces_update)(?![\w-])/u.test(text.slice(index, index + 40))) continue;
      // React Native worklet names derived from pnpm source filenames.
      if (/^[pP]npm_[a-zA-Z]+(?:Tsx?|Js)\d/u.test(text.slice(Math.max(0, index - 1), index + 80))) continue;
    }
    if (prefix === 'sk-') {
      const token = text.slice(index, index + 80);
      if (/^sk-(?:ssh-ed25519|ecdsa-sha2-nistp256)-cert-v01@openssh\.com/u.test(token)) continue;
      const before = text.slice(Math.max(0, index - 8), index);
      if (
        before.endsWith('ma') &&
        /^sk-(?:image-(?:linear|radial|conic)-(?:from|to)-(?:pos|color)|background-color-(?:default|props)|stroke-(?:color|width)-default)(?![\w-])/u.test(
          token,
        )
      )
        continue;
      if (
        before.endsWith('ta') &&
        /^sk-(?:reset-reminders-after-(?:navigation|compaction)|detail-(?:focused-today|run-note-text|run-reported-ref|confirm-remove|cancel-remove|subject-input|description-input|message-input)|list-items-extension-)(?![\w-])/u.test(
          token,
        )
      )
        continue;
      // Adjacent icon and UI strings in the Hermes string table.
      if (before.endsWith('fla') && /^sk-(?:conical-offrom|roundLabel)/u.test(token)) continue;
      if (before.endsWith('ta') && /^sk-alt(?:Lucide|_hasTriggered)/u.test(token)) continue;
      if (before.endsWith('asteri') && token.startsWith('sk-square-arrow-right-enter')) continue;
      if (before.endsWith('a') && token.startsWith('sk-dismissedActionativeDashboard')) continue;
    }
    return true;
  }
  return false;
}

// Scan source maps and binary payloads too. Never print matching content.
/** @type {Array<[string, { test(text: string): boolean }]>} */
const leakPatterns = [
  // Only the literal virtual paths used by Cloudflare, sandbox, Emscripten, VPS setup and JSDoc examples.
  [
    'home path',
    /(?:\/Users\/|(?<!\$STATE_ROOT(?=\/home\/\.po'))\/home\/(?!(?:po(?:\/\.pi\/agent|\/\.po\/|\/)?|user(?:\/(?:\.local|po-host-artifacts|documents(?:\/file\.txt)?|file\.txt|newfile\.ts))?|web_user)(?=\\?["'\x60]|;|\s|$))|[A-Za-z]:\\+Users\\+)[\w.-]+/u,
  ],
  ['private repository', /agirepo|(?<!x-)po-internal|po-internal(?!-agent-binding\b)/iu],
  ['private registry', /pack\.agimon\.win|npm\.pkg\.github\.com/iu],
  // The bundled PKCS#8 validators compare the header, not key material.
  // `[ ]` keeps Gitleaks from reading this pattern as a key.
  [
    'private key',
    /(?<!pkcs8\.indexOf\("(?=-----BEGIN PRIVATE[ ]KEY-----"\) !== 0))(?<!\/\^(?=-----BEGIN PRIVATE[ ]KEY-----\\{1,2}s\+\(\[A-Za-z0-9\+\/=\\{1,2}s\]\+\?\)\\{1,2}s\+-----END PRIVATE KEY-----\\{1,2}s\*\$\/u))-----BEGIN (?:[A-Z0-9 ]+ )?PRIVATE KEY-----/u,
  ],
  ['credential', { test: hasCredential }],
];

const tailcat = 'modules/po-tailcat/ios';
const nativeFiles = [
  'generated/richAssets.json',
  'app.config.ts',
  tailcat + '/TailcatKit/TailcatClient.swift',
  tailcat + '/TAILCAT-LICENSE',
  tailcat + '/CTailcat.xcframework/Info.plist',
  ...['ios-arm64', 'ios-arm64_x86_64-simulator'].flatMap((slice) =>
    ['libtailcat.a', 'Headers/tailcat.h', 'Headers/module.modulemap'].map(
      (file) => tailcat + '/CTailcat.xcframework/' + slice + '/' + file,
    ),
  ),
];

export function tarballFindings(files, expectedName, expectedVersion) {
  const manifest = files.get('package/package.json');
  if (!manifest) return ['missing package/package.json'];
  let pkg;
  try {
    pkg = JSON.parse(manifest.toString('utf8'));
  } catch {
    // JSON parser diagnostics can include the input bytes.
    return ['invalid package/package.json'];
  }
  if (!pkg || typeof pkg !== 'object' || Array.isArray(pkg)) return ['invalid package/package.json'];
  const issues = [];
  if (typeof pkg.name !== 'string' || !pkg.name || (expectedName && expectedName !== pkg.name))
    issues.push('package/package.json: unexpected package name');
  if (typeof pkg.version !== 'string' || !pkg.version || (expectedVersion && expectedVersion !== pkg.version)) {
    issues.push('package/package.json: unexpected package version');
  }
  if (pkg.private || pkg.publishConfig?.access === 'restricted') issues.push('package/package.json: private package');
  const registry = pkg.publishConfig?.registry;
  if (registry !== undefined && !/^https:\/\/registry\.npmjs\.org\/?$/u.test(registry)) {
    issues.push('package/package.json: non-public publish registry');
  }
  const native = pkg.name === '@agimon-ai/po-native';
  const bins = typeof pkg.bin === 'string' ? [pkg.bin] : Object.values(pkg.bin ?? {});
  const required = [pkg.main, pkg.module, pkg.types, ...bins, ...(native ? nativeFiles : [])];
  for (const entry of new Set(required.filter(Boolean))) {
    if (typeof entry !== 'string' || leakPatterns.some(([, pattern]) => pattern.test(entry))) {
      issues.push('package/package.json: invalid entry path');
      continue;
    }
    const rel = 'package/' + entry.replace(/^\.\//u, '');
    if (!files.get(rel)?.length) issues.push('missing or empty ' + rel);
  }
  for (const [rel, bytes] of files) {
    const location = leakPatterns.some(([, pattern]) => pattern.test(rel)) ? '[redacted path]' : rel;
    if (/\/(?:android\/build|\.gradle|\.cxx|DerivedData|ios\/build)\/|\.(?:apk|aab|ipa|class|dex)$/u.test(rel))
      issues.push(location + ': build output');
    if (native && /\.(?:story|stories?)\.[cm]?[jt]sx?$/u.test(rel)) issues.push(location + ': native story');
    if (
      /\/(?:\.npmrc|\.env(?:\.(?!example$|sample$)[^/]+)?|[^/]+\.(?:p8|p12|jks|keystore|mobileprovision))$/iu.test(rel)
    )
      issues.push(location + ': credential file');
    const content = bytes.toString('latin1');
    for (const [reason, pattern] of leakPatterns) {
      // Upstream precompiled WASM and runner binaries embed generic build/sample paths.
      let text = content;
      if (reason === 'home path') {
        if (pkg.name === '@agimon-ai/po-cloudflare' && rel === 'package/dist/photon_rs_bg.wasm') {
          text = text.replaceAll('C:\\Users\\silvi', '');
        } else if (
          /^@agimon-ai\/po-runner-rmux-/u.test(pkg.name) &&
          /^package\/vendor\/(?:bin\/rmux(?:-daemon)?|libexec\/rmux\/rmux)$/u.test(rel)
        ) {
          text = text
            .replaceAll('/Users/runner/.cargo/registry/src', '')
            .replaceAll('/home/runner/.cargo/registry/src', '');
        } else if (/^@agimon-ai\/po-runner-rtk-/u.test(pkg.name) && rel === 'package/vendor/bin/rtk') {
          text = text
            .replaceAll('/Users/runner/.cargo/registry/src', '')
            .replaceAll('/home/runner/.cargo/registry/src', '')
            .replace(/\/(?:home\/user|Users\/dev)(?=\/|["'\s\x00]|$)/gu, '');
        }
      }
      if (pattern.test(rel) || pattern.test(text)) issues.push(location + ': ' + reason);
    }
  }
  return issues;
}

function checkTarball(tgzPath, expectedName, expectedVersion) {
  const issues = tarballFindings(unpackTarballToMap(tgzPath), expectedName, expectedVersion);
  if (issues.length) throw new Error([path.basename(tgzPath) + ': tarball check failed', ...issues].join('\n'));
}

export function diffTarballContents(leftPath, rightPath) {
  const left = unpackTarballToMap(leftPath);
  const right = unpackTarballToMap(rightPath);
  const diffs = [];
  for (const [rel, bytes] of left) {
    if (!right.has(rel)) diffs.push(`missing in local pack: ${rel}`);
    else if (!bytes.equals(right.get(rel))) diffs.push(`content differs: ${rel}`);
  }
  for (const rel of right.keys()) {
    if (!left.has(rel)) diffs.push(`extra in local pack: ${rel}`);
  }
  return diffs;
}

export function extractFileFromTarball(tgzPath, memberPath) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-tarball-extract-'));
  try {
    execFileSync('tar', ['-xzf', tgzPath, '-C', dir, memberPath], { stdio: ['ignore', 'pipe', 'pipe'] });
    return fs.readFileSync(path.join(dir, memberPath));
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
}

export function parseRemoteTagsOutput(stdout) {
  const map = new Map();
  for (const line of stdout.split('\n')) {
    const trimmed = line.trim();
    if (!trimmed) continue;
    const [sha, ref] = trimmed.split(/\s+/u);
    if (!sha || !ref || !ref.startsWith('refs/tags/')) continue;
    const peeled = ref.endsWith('^{}');
    const tag = ref.slice('refs/tags/'.length).replace(/\^\{\}$/u, '');
    if (peeled || !map.has(tag)) map.set(tag, sha);
  }
  return map;
}

export function readRemoteTags(cwd, exec = execFileSync) {
  const out = exec('git', ['ls-remote', '--tags', 'origin'], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    // Every release adds about 100 tags; the default 1 MiB buffer overflowed at alpha.238.
    maxBuffer: 256 * 1024 * 1024,
  });
  return parseRemoteTagsOutput(out);
}

function findFirstRecordingCommit(cwd, relativeManifestPath, targetVersion, exec = execFileSync) {
  // Skip commits that deleted the manifest; a package can be removed and restored later.
  const log = exec('git', ['log', '--reverse', '--diff-filter=d', '--format=%H', '--', relativeManifestPath], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  for (const sha of log
    .split('\n')
    .map((s) => s.trim())
    .filter(Boolean)) {
    const content = exec('git', ['show', `${sha}:${relativeManifestPath}`], {
      cwd,
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let parsed;
    try {
      parsed = JSON.parse(content);
    } catch (error) {
      console.warn(
        `Skipping unparseable historical manifest ${relativeManifestPath} at ${sha}: ${error instanceof Error ? error.message : String(error)}`,
      );
      continue;
    }
    if (parsed.version === targetVersion) return sha;
  }
  return null;
}

export async function prepareCandidateBundle({
  cwd,
  outDir,
  registry = 'https://registry.npmjs.org',
  releaseCommitSha,
  remoteTagsMap,
  fetchImpl = fetch,
  execImpl = execFileSync,
  packages: explicitPackages,
  writeCatalog = true,
}) {
  const resolvedOut = path.resolve(outDir);
  fs.mkdirSync(resolvedOut, { recursive: true });
  const commitSha =
    releaseCommitSha ??
    execImpl('git', ['rev-parse', 'HEAD'], { cwd, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  if (!COMMIT_SHA.test(commitSha)) throw new Error(`Invalid releaseCommitSha: ${commitSha}`);

  const remoteTags = remoteTagsMap ?? readRemoteTags(cwd, execImpl);

  // Build deterministic git archive of releaseCommitSha.
  const sourceArchivePath = path.join(resolvedOut, 'source.tar');
  execImpl('git', ['archive', '--format=tar', `--output=${sourceArchivePath}`, commitSha], {
    cwd,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const sourceArchiveSha256 = sha256Hex(fs.readFileSync(sourceArchivePath));

  const allPackages = explicitPackages ?? listPublicPackages(cwd);
  const cliEntry = allPackages.find((pkg) => pkg.manifest.name === '@agimon-ai/po-cli');
  const nonCliEntries = allPackages.filter((pkg) => pkg.manifest.name !== '@agimon-ai/po-cli');

  const records = [];
  const normalizedRegistry = registry.replace(/\/+$/u, '');

  const processPackage = async (pkg, { verifyCatalogBytes } = {}) => {
    const { name, version } = pkg.manifest;
    const filename = archiveFilename({ name, version });
    const destination = path.join(resolvedOut, filename);
    const tag = `${name}@${version}`;
    const metaUrl = `${normalizedRegistry}/${name}/${version}`;
    const response = await fetchImpl(metaUrl, { headers: { accept: 'application/json' } });

    if (response.status === 404) {
      const existingRemoteSha = remoteTags.get(tag);
      if (existingRemoteSha && existingRemoteSha !== commitSha) {
        throw new Error(
          `Remote tag ${tag} already points to ${existingRemoteSha}, refusing to prepare new candidate at ${commitSha}.`,
        );
      }
      execImpl('pnpm', ['pack', '--out', destination, '--silent'], {
        cwd: pkg.directory,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      if (!fs.existsSync(destination)) throw new Error(`pnpm pack produced no tarball for ${tag}`);
      checkTarball(destination, name, version);
      const sha512 = sha512Integrity(fs.readFileSync(destination));
      records.push({ name, version, source: 'candidate', filename, sha512, expectedTagSha: commitSha });
      return;
    }

    if (response.status !== 200) {
      throw new Error(`npm registry returned HTTP ${response.status} for ${tag}`);
    }

    const versionDoc = await response.json();
    const tarballUrl = versionDoc?.dist?.tarball;
    const expectedIntegrity = versionDoc?.dist?.integrity;
    if (typeof tarballUrl !== 'string' || typeof expectedIntegrity !== 'string') {
      throw new Error(`Missing dist.tarball or dist.integrity from registry metadata for ${tag}`);
    }
    const tarResponse = await fetchImpl(tarballUrl);
    if (tarResponse.status !== 200) {
      throw new Error(`Failed downloading registry tarball for ${tag}: HTTP ${tarResponse.status}`);
    }
    const registryBytes = Buffer.from(await tarResponse.arrayBuffer());
    const registrySha512 = sha512Integrity(registryBytes);
    if (registrySha512 !== expectedIntegrity) {
      throw new Error(
        `Registry tarball SHA-512 mismatch for ${tag}: expected ${expectedIntegrity}, got ${registrySha512}`,
      );
    }

    // Compare unpacked registry payload against a temporary local pack; fail closed on any diff.
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'po-candidate-cmp-'));
    try {
      const localPackPath = path.join(tmpDir, filename);
      const registryPackPath = path.join(tmpDir, `registry-${filename}`);
      fs.writeFileSync(registryPackPath, registryBytes);
      execImpl('pnpm', ['pack', '--out', localPackPath, '--silent'], {
        cwd: pkg.directory,
        stdio: ['ignore', 'pipe', 'pipe'],
      });
      checkTarball(registryPackPath, name, version);
      const diffs = diffTarballContents(registryPackPath, localPackPath);
      if (diffs.length > 0) {
        throw new Error(
          `Package ${tag} already exists on npm with different content (${diffs.slice(0, 5).join('; ')}). Bump its version before releasing.`,
        );
      }
      if (verifyCatalogBytes) {
        const extractedCatalog = extractFileFromTarball(registryPackPath, 'package/dist/catalog/index.json');
        if (!extractedCatalog.equals(verifyCatalogBytes)) {
          throw new Error(
            `@agimon-ai/po-cli@${version} is already published with a different package catalogue. Bump @agimon-ai/po-cli before releasing.`,
          );
        }
      }
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }

    fs.writeFileSync(destination, registryBytes);
    const relativeManifest = path.relative(cwd, path.join(pkg.directory, 'package.json')).split(path.sep).join('/');
    const historicalSha = remoteTags.get(tag) ?? findFirstRecordingCommit(cwd, relativeManifest, version, execImpl);
    if (!historicalSha || !COMMIT_SHA.test(historicalSha)) {
      throw new Error(`Could not resolve historical commit SHA for already-published package ${tag}.`);
    }
    records.push({
      name,
      version,
      source: 'registry',
      filename,
      sha512: registrySha512,
      expectedTagSha: historicalSha,
    });
  };

  for (const pkg of nonCliEntries) {
    await processPackage(pkg);
  }

  let catalogSha256 = null;
  let catalogBytes = null;
  if (writeCatalog && cliEntry) {
    const catalogOutDir = path.join(cliEntry.directory, 'dist/catalog');
    writePackageCatalog({ root: cwd, outDir: catalogOutDir, tarballDir: resolvedOut });
    catalogBytes = fs.readFileSync(path.join(catalogOutDir, 'index.json'));
    catalogSha256 = sha256Hex(catalogBytes);
  }

  if (cliEntry) {
    await processPackage(cliEntry, { verifyCatalogBytes: catalogBytes ?? undefined });
  }

  records.sort((a, b) => (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));
  const manifest = {
    version: 1,
    releaseCommitSha: commitSha,
    sourceArchiveSha256,
    catalogSha256,
    packages: records,
  };
  const manifestBytes = Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`, 'utf8');
  fs.writeFileSync(path.join(resolvedOut, 'candidate-manifest.json'), manifestBytes);
  return { manifest, manifestSha256: sha256Hex(manifestBytes) };
}

export function verifyCandidateBundle({
  bundleDir,
  expectedCommitSha,
  expectedManifestSha256,
  extractCatalogPath,
  requireCatalog = true,
}) {
  const resolvedBundle = path.resolve(bundleDir);
  const manifestPath = path.join(resolvedBundle, 'candidate-manifest.json');
  if (!fs.existsSync(manifestPath)) throw new Error(`Missing candidate-manifest.json in ${resolvedBundle}`);
  const manifestBytes = fs.readFileSync(manifestPath);
  const manifestSha256 = sha256Hex(manifestBytes);
  if (expectedManifestSha256 !== undefined) {
    if (!SHA256_HEX.test(expectedManifestSha256) || manifestSha256 !== expectedManifestSha256) {
      throw new Error(`Candidate manifest SHA-256 mismatch: expected ${expectedManifestSha256}, got ${manifestSha256}`);
    }
  }
  const manifest = JSON.parse(manifestBytes.toString('utf8'));
  if (!COMMIT_SHA.test(manifest.releaseCommitSha ?? '')) {
    throw new Error(`Invalid manifest releaseCommitSha: ${String(manifest.releaseCommitSha)}`);
  }
  if (expectedCommitSha !== undefined && manifest.releaseCommitSha !== expectedCommitSha) {
    throw new Error(
      `Candidate manifest releaseCommitSha mismatch: expected ${expectedCommitSha}, got ${manifest.releaseCommitSha}`,
    );
  }
  const sourceArchivePath = path.join(resolvedBundle, 'source.tar');
  if (!fs.existsSync(sourceArchivePath)) throw new Error('Missing source.tar in candidate bundle');
  const actualSourceSha = sha256Hex(fs.readFileSync(sourceArchivePath));
  if (actualSourceSha !== manifest.sourceArchiveSha256) {
    throw new Error(
      `Candidate source.tar SHA-256 mismatch: expected ${manifest.sourceArchiveSha256}, got ${actualSourceSha}`,
    );
  }
  if (!Array.isArray(manifest.packages) || manifest.packages.length === 0) {
    throw new Error('Candidate manifest contains no packages');
  }
  const byName = new Map();
  for (const entry of manifest.packages) {
    if (entry.source !== 'candidate' && entry.source !== 'registry') {
      throw new Error(`Invalid candidate entry source for ${entry.name}: ${String(entry.source)}`);
    }
    if (!COMMIT_SHA.test(entry.expectedTagSha ?? '')) {
      throw new Error(`Invalid expectedTagSha for ${entry.name}: ${String(entry.expectedTagSha)}`);
    }
    const tgzPath = path.join(resolvedBundle, entry.filename);
    if (!fs.existsSync(tgzPath)) throw new Error(`Missing candidate tarball ${entry.filename}`);
    const actualSha512 = sha512Integrity(fs.readFileSync(tgzPath));
    if (actualSha512 !== entry.sha512) {
      throw new Error(`Candidate tarball SHA-512 mismatch for ${entry.name}@${entry.version}`);
    }
    checkTarball(tgzPath, entry.name, entry.version);
    byName.set(entry.name, entry);
  }

  const cliEntry = byName.get('@agimon-ai/po-cli');
  if (requireCatalog && cliEntry) {
    const cliTarball = path.join(resolvedBundle, cliEntry.filename);
    const catalogBytes = extractFileFromTarball(cliTarball, 'package/dist/catalog/index.json');
    const actualCatalogSha = sha256Hex(catalogBytes);
    if (actualCatalogSha !== manifest.catalogSha256) {
      throw new Error(
        `Extracted catalogue SHA-256 mismatch: expected ${manifest.catalogSha256}, got ${actualCatalogSha}`,
      );
    }
    const catalog = JSON.parse(catalogBytes.toString('utf8'));
    for (const layer of catalog.pluginCatalog?.layers ?? []) {
      for (const member of layer.packages ?? []) {
        const pinned = byName.get(member.name);
        if (!pinned) throw new Error(`Curated pin ${member.name} missing from candidate manifest`);
        if (pinned.version !== member.version || pinned.sha512 !== member.integrity) {
          throw new Error(`Curated pin integrity/version drift for ${member.name}`);
        }
      }
    }
    if (extractCatalogPath) {
      fs.mkdirSync(path.dirname(extractCatalogPath), { recursive: true });
      fs.writeFileSync(extractCatalogPath, catalogBytes);
    }
  }

  return { manifest, manifestSha256 };
}

export async function verifyProducerRunAndArtifact({
  repository,
  runId,
  expectedWorkflowPath = '.github/workflows/release-prepare.yml',
  expectedHeadSha,
  expectedArtifactId,
  expectedArtifactDigest,
  token,
  apiBase = 'https://api.github.com',
  apiFetch = fetch,
}) {
  if (!repository || !/^\d+$/u.test(String(runId)) || !/^\d+$/u.test(String(expectedArtifactId))) {
    throw new Error('Producer verification requires repository, numeric candidate_run_id, and expected_artifact_id');
  }
  if (!COMMIT_SHA.test(expectedHeadSha ?? '')) {
    throw new Error(`Invalid expectedHeadSha: ${String(expectedHeadSha)}`);
  }
  if (!/^sha256:[a-f0-9]{64}$/u.test(expectedArtifactDigest ?? '')) {
    throw new Error(`Invalid expectedArtifactDigest (must be sha256:<64-hex>): ${String(expectedArtifactDigest)}`);
  }
  const headers = {
    accept: 'application/vnd.github+json',
    'x-github-api-version': '2022-11-28',
    ...(token ? { authorization: `Bearer ${token}` } : {}),
  };
  const fetchJson = async (urlPath) => {
    const res = await apiFetch(`${apiBase}${urlPath}`, { headers });
    if (!res.ok) throw new Error(`GitHub API ${urlPath} failed with HTTP ${res.status}`);
    return res.json();
  };

  const run = await fetchJson(`/repos/${repository}/actions/runs/${runId}`);
  if (run.repository?.full_name !== repository) {
    throw new Error(`Producer run ${runId} belongs to ${String(run.repository?.full_name)}, expected ${repository}`);
  }
  if (run.path !== expectedWorkflowPath) {
    throw new Error(`Producer run ${runId} workflow path is ${String(run.path)}, expected ${expectedWorkflowPath}`);
  }
  if (run.head_sha !== expectedHeadSha) {
    throw new Error(`Producer run ${runId} head_sha is ${String(run.head_sha)}, expected ${expectedHeadSha}`);
  }
  if (run.status !== 'completed' || run.conclusion !== 'success') {
    throw new Error(`Producer run ${runId} is not successful (status=${run.status}, conclusion=${run.conclusion})`);
  }

  const jobsDoc = await fetchJson(`/repos/${repository}/actions/runs/${runId}/jobs?per_page=100`);
  const prepareJob = (jobsDoc.jobs ?? []).find((job) => job.name === 'prepare-candidate');
  if (!prepareJob || prepareJob.status !== 'completed' || prepareJob.conclusion !== 'success') {
    throw new Error(
      `Producer job prepare-candidate on run ${runId} is not successful (status=${prepareJob?.status}, conclusion=${prepareJob?.conclusion})`,
    );
  }

  const artifactsDoc = await fetchJson(`/repos/${repository}/actions/runs/${runId}/artifacts?per_page=100`);
  const artifact = (artifactsDoc.artifacts ?? []).find((item) => String(item.id) === String(expectedArtifactId));
  if (!artifact) {
    throw new Error(`Artifact ${expectedArtifactId} does not belong to producer run ${runId}`);
  }
  if (artifact.expired !== false) {
    throw new Error(`Candidate artifact ${expectedArtifactId} is expired`);
  }
  if (artifact.digest !== expectedArtifactDigest) {
    throw new Error(
      `Candidate artifact ${expectedArtifactId} digest mismatch: expected ${expectedArtifactDigest}, got ${String(artifact.digest)}`,
    );
  }
  return { run, prepareJob, artifact };
}

export async function verifyAntiRollback({ manifest, getDistTags, targetTags = ['alpha', 'latest'] }) {
  for (const entry of manifest.packages) {
    const tags = await getDistTags(entry.name);
    if (!tags) continue;
    for (const tag of targetTags) {
      const current = tags[tag];
      if (!current) continue;
      if (compareSemver(entry.version, current) < 0) {
        throw new Error(
          `Anti-rollback guard rejected ${entry.name}@${entry.version}: dist-tag "${tag}" is already at newer version ${current}.`,
        );
      }
    }
  }
}

export function planManifestTagRefs({ manifest, remoteTagsMap }) {
  const refs = [];
  for (const entry of manifest.packages) {
    const tag = `${entry.name}@${entry.version}`;
    const existing = remoteTagsMap.get(tag);
    if (existing) {
      if (existing !== entry.expectedTagSha) {
        throw new Error(
          `Remote tag ${tag} points to ${existing}, expected ${entry.expectedTagSha}; refusing to overwrite or ignore drift.`,
        );
      }
      continue;
    }
    refs.push(`${entry.expectedTagSha}:refs/tags/${tag}`);
  }
  return refs;
}

async function fetchNpmDistTags(name, registry) {
  const res = await fetch(`${registry.replace(/\/+$/u, '')}/${name}`, {
    headers: { accept: 'application/json' },
  });
  if (res.status === 404) return null;
  if (res.status !== 200) throw new Error(`npm metadata lookup failed for ${name}: HTTP ${res.status}`);
  const doc = await res.json();
  return doc['dist-tags'] ?? null;
}

async function runCli(argv = process.argv.slice(2)) {
  const [command, ...rest] = argv;
  if (command === 'check-tarballs') {
    if (!rest.length) throw new Error('check-tarballs requires one or more .tgz paths');
    for (const tgz of rest) {
      try {
        checkTarball(tgz);
      } catch (error) {
        console.error(error.message);
        process.exitCode = 1;
      }
    }
    return;
  }
  if (command === 'prepare') {
    const { values } = parseArgs({
      args: rest,
      options: {
        'out-dir': { type: 'string' },
        registry: { type: 'string' },
        commit: { type: 'string' },
        'remote-tags-file': { type: 'string' },
      },
    });
    if (!values['out-dir']) throw new Error('prepare requires --out-dir <dir>');
    const result = await prepareCandidateBundle({
      cwd: process.cwd(),
      outDir: values['out-dir'],
      registry: values.registry ?? process.env.NPM_REGISTRY ?? 'https://registry.npmjs.org',
      releaseCommitSha: values.commit ?? process.env.GITHUB_SHA,
      remoteTagsMap:
        values['remote-tags-file'] === undefined
          ? undefined
          : parseRemoteTagsOutput(fs.readFileSync(values['remote-tags-file'], 'utf8')),
    });
    console.log(
      JSON.stringify({
        releaseCommitSha: result.manifest.releaseCommitSha,
        sourceArchiveSha256: result.manifest.sourceArchiveSha256,
        catalogSha256: result.manifest.catalogSha256,
        manifestSha256: result.manifestSha256,
        packageCount: result.manifest.packages.length,
        candidateCount: result.manifest.packages.filter((p) => p.source === 'candidate').length,
        registryCount: result.manifest.packages.filter((p) => p.source === 'registry').length,
      }),
    );
    return;
  }

  if (command === 'verify') {
    const { values } = parseArgs({
      args: rest,
      options: {
        'bundle-dir': { type: 'string' },
        'expected-commit': { type: 'string' },
        'expected-manifest-sha256': { type: 'string' },
        'extract-catalog': { type: 'string' },
      },
    });
    if (!values['bundle-dir']) throw new Error('verify requires --bundle-dir <dir>');
    const { manifest, manifestSha256 } = verifyCandidateBundle({
      bundleDir: values['bundle-dir'],
      expectedCommitSha: values['expected-commit'],
      expectedManifestSha256: values['expected-manifest-sha256'],
      extractCatalogPath: values['extract-catalog'],
    });
    console.log(
      JSON.stringify({
        verified: true,
        releaseCommitSha: manifest.releaseCommitSha,
        manifestSha256,
        packageCount: manifest.packages.length,
      }),
    );
    return;
  }

  if (command === 'verify-producer') {
    const { values } = parseArgs({
      args: rest,
      options: {
        repo: { type: 'string' },
        'run-id': { type: 'string' },
        'workflow-path': { type: 'string' },
        'head-sha': { type: 'string' },
        'artifact-id': { type: 'string' },
        'artifact-digest': { type: 'string' },
      },
    });
    const res = await verifyProducerRunAndArtifact({
      repository: values.repo ?? process.env.GITHUB_REPOSITORY,
      runId: values['run-id'],
      expectedWorkflowPath: values['workflow-path'] ?? '.github/workflows/release-prepare.yml',
      expectedHeadSha: values['head-sha'] ?? process.env.GITHUB_SHA,
      expectedArtifactId: values['artifact-id'],
      expectedArtifactDigest: values['artifact-digest'],
      token: process.env.GH_TOKEN ?? process.env.GITHUB_TOKEN,
    });
    console.log(JSON.stringify({ verified: true, runId: res.run.id, artifactId: res.artifact.id }));
    return;
  }

  if (command === 'anti-rollback') {
    const { values } = parseArgs({
      args: rest,
      options: {
        'bundle-dir': { type: 'string' },
        registry: { type: 'string' },
        tags: { type: 'string' },
      },
    });
    if (!values['bundle-dir']) throw new Error('anti-rollback requires --bundle-dir <dir>');
    const manifest = JSON.parse(fs.readFileSync(path.join(values['bundle-dir'], 'candidate-manifest.json'), 'utf8'));
    const registry = values.registry ?? process.env.NPM_REGISTRY ?? 'https://registry.npmjs.org';
    const targetTags = (values.tags ?? 'alpha,latest').split(',').filter(Boolean);
    await verifyAntiRollback({
      manifest,
      targetTags,
      getDistTags: (name) => fetchNpmDistTags(name, registry),
    });
    console.log(
      `Anti-rollback guard passed for ${manifest.packages.length} package(s) on tags [${targetTags.join(', ')}].`,
    );
    return;
  }

  if (command === 'plan-tags') {
    const { values } = parseArgs({
      args: rest,
      options: {
        'bundle-dir': { type: 'string' },
      },
    });
    if (!values['bundle-dir']) throw new Error('plan-tags requires --bundle-dir <dir>');
    const manifest = JSON.parse(fs.readFileSync(path.join(values['bundle-dir'], 'candidate-manifest.json'), 'utf8'));
    const remoteTagsMap = readRemoteTags(process.cwd());
    const refs = planManifestTagRefs({ manifest, remoteTagsMap });
    for (const ref of refs) console.log(ref);
    return;
  }

  throw new Error(`Unknown release-candidate subcommand: ${String(command)}`);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  await runCli();
}
