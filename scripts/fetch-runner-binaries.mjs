#!/usr/bin/env node
// Materializes the Runner's native payloads from their upstream GitHub releases.
//
// These binaries used to live in the repository through Git LFS. That put ~156 MB
// behind every clone and metered it against a bandwidth quota that a few hundred
// clones exhaust, at which point cloning fails for everyone. Upstream already
// publishes the exact artifacts, so the repository records their checksums and
// fetches on demand instead of storing them.
//
//   node scripts/fetch-runner-binaries.mjs            materialize what is missing
//   node scripts/fetch-runner-binaries.mjs --check    verify only, exit 1 on drift
//   node scripts/fetch-runner-binaries.mjs --force    re-download and replace
//
// Every file is verified against a pinned SHA-256 before it is installed. A
// mismatch aborts rather than writing, so a tampered or truncated download can
// never land in a package that is about to be published.

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pipeline } from 'node:stream/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { pathToFileURL } from 'node:url';

const root = process.cwd();
const cacheRoot = path.join(root, '.nx-cache', 'runner-binaries');
const EXECUTABLE_MODE = 0o755;
const DOWNLOAD_ATTEMPTS = 5;
const DOWNLOAD_RETRY_BASE_MS = 1000;
const HTTP_REQUEST_TIMEOUT = 408;
const HTTP_TOO_MANY_REQUESTS = 429;
const HTTP_SERVER_ERROR = 500;

const RMUX_TAG = 'v0.10.0';
const RMUX_REPO = 'Helvesec/rmux';
const RTK_TAG = 'v0.45.0';
const RTK_REPO = 'rtk-ai/rtk';

/**
 * One entry per platform package.
 *
 * `archiveRoot` is the directory the tarball unpacks into, '' when the archive
 * has no wrapping directory. `files` maps the path inside that root to the path
 * inside the package's vendor directory, with the SHA-256 the extracted file
 * must have.
 */
export const TARGETS = [
  {
    package: 'packages/utils/po-runner-rmux-darwin-arm64',
    repo: RMUX_REPO,
    tag: RMUX_TAG,
    asset: 'rmux-0.10.0-macos-aarch64.tar.gz',
    archiveRoot: 'rmux-0.10.0-macos-aarch64',
    files: {
      'bin/rmux': '211f2e1ff0225e41de0529c3e46a9d43672060282a0106bbc4f7e944549cb1b3',
      'bin/rmux-daemon': 'b98b2238a72373b48c4d5a700999ca99c2086915d7306f0ad476f0c50d36dd9f',
      'libexec/rmux/rmux': '8604f849820fae60454532af95567c0d2f6da04aa7e9c8e20e2c34e0ff996662',
    },
  },
  {
    package: 'packages/utils/po-runner-rmux-darwin-x64',
    repo: RMUX_REPO,
    tag: RMUX_TAG,
    asset: 'rmux-0.10.0-macos-x86_64.tar.gz',
    archiveRoot: 'rmux-0.10.0-macos-x86_64',
    files: {
      'bin/rmux': '23f57911b0fe559e9c109566b578fa016abb0704799346de6ea9604dbf30cd77',
      'bin/rmux-daemon': '48bc466bb9f8f506762506d5a8c1b087d3f6e680c8f4a3981bca74c64ad84075',
      'libexec/rmux/rmux': 'ab97df3e7e85b607a3c21d6a688887b4bec427a2e4bc66e54ba8bb5c60f77a48',
    },
  },
  {
    package: 'packages/utils/po-runner-rmux-linux-arm64',
    repo: RMUX_REPO,
    tag: RMUX_TAG,
    asset: 'rmux-0.10.0-linux-aarch64.tar.gz',
    archiveRoot: 'rmux-0.10.0-linux-aarch64',
    files: {
      'bin/rmux': '4551f8ea29885bdf4c062db86c4dd4d81671a64568a5d9b83690bc7e9828704a',
      'bin/rmux-daemon': '827c952a79bfb0b8191c7e0b072a37b2840eb07c3e1fc522c5b379afac3a0c87',
      'libexec/rmux/rmux': '47a66c0d538723c71bff837745f6df64ff7823f49af8c5c2d2c532d4866cdc86',
    },
  },
  {
    package: 'packages/utils/po-runner-rmux-linux-x64',
    repo: RMUX_REPO,
    tag: RMUX_TAG,
    asset: 'rmux-0.10.0-linux-x86_64.tar.gz',
    archiveRoot: 'rmux-0.10.0-linux-x86_64',
    files: {
      'bin/rmux': '166d4c7c143472e8dc0def448958c35556a99a1f4be730cda41dbbe2a7da7e40',
      'bin/rmux-daemon': 'ab154ea2f0798cef7e4dde0b7142dcad576b4872985c90b37c07348c04b03a5d',
      'libexec/rmux/rmux': '6f618f8b67979a726d78e16247ff04fa4b802587ed775f63701b1be8bcbe0ead',
    },
  },
  {
    package: 'packages/utils/po-runner-rtk-darwin-arm64',
    repo: RTK_REPO,
    tag: RTK_TAG,
    asset: 'rtk-aarch64-apple-darwin.tar.gz',
    archiveRoot: '',
    files: { 'bin/rtk': '17d00d61a533a442c61f1be49d8a9321225557f64021d5b70fd8eb75ed8fb0be' },
    sources: { 'bin/rtk': 'rtk' },
  },
  {
    package: 'packages/utils/po-runner-rtk-darwin-x64',
    repo: RTK_REPO,
    tag: RTK_TAG,
    asset: 'rtk-x86_64-apple-darwin.tar.gz',
    archiveRoot: '',
    files: { 'bin/rtk': '0bd454d361563e66f16661f008896b85a8f0033fb07eabcc74c480085cda5afd' },
    sources: { 'bin/rtk': 'rtk' },
  },
  {
    package: 'packages/utils/po-runner-rtk-linux-arm64',
    repo: RTK_REPO,
    tag: RTK_TAG,
    asset: 'rtk-aarch64-unknown-linux-gnu.tar.gz',
    archiveRoot: '',
    files: { 'bin/rtk': '9b844beeb5bc6e6ecd87199fcee11d304b51642b06b3435a09f0b660452cc553' },
    sources: { 'bin/rtk': 'rtk' },
  },
  {
    package: 'packages/utils/po-runner-rtk-linux-x64',
    repo: RTK_REPO,
    tag: RTK_TAG,
    asset: 'rtk-x86_64-unknown-linux-musl.tar.gz',
    archiveRoot: '',
    files: { 'bin/rtk': '99e0cff729d52297a23eb832f809d9773ba7c32de818dfe76b2cdd900a951535' },
    sources: { 'bin/rtk': 'rtk' },
  },
];

function sha256(filePath) {
  return crypto.createHash('sha256').update(fs.readFileSync(filePath)).digest('hex');
}

function isMaterialized(target) {
  return Object.entries(target.files).every(([relative, expected]) => {
    const filePath = path.join(root, target.package, 'vendor', relative);
    return fs.existsSync(filePath) && sha256(filePath) === expected;
  });
}

function retryableStatus(status) {
  return status === HTTP_REQUEST_TIMEOUT || status === HTTP_TOO_MANY_REQUESTS || status >= HTTP_SERVER_ERROR;
}

async function retryDownload(target, attempt, error) {
  if (attempt >= DOWNLOAD_ATTEMPTS) throw error;
  const delayMs = DOWNLOAD_RETRY_BASE_MS * 2 ** (attempt - 1);
  process.stderr.write(
    `  ${target.asset} download failed (attempt ${attempt}/${DOWNLOAD_ATTEMPTS}), retrying in ${delayMs}ms: ${error.message}\n`,
  );
  await delay(delayMs);
}

async function githubAssetApiUrl(target) {
  const releaseUrl = `https://api.github.com/repos/${target.repo}/releases/tags/${encodeURIComponent(target.tag)}`;
  const response = await fetch(releaseUrl, { headers: { Accept: 'application/vnd.github+json' } });
  if (!response.ok) {
    await response.body?.cancel().catch(() => undefined);
    throw new Error(`${releaseUrl} returned ${response.status}`);
  }
  const release = await response.json();
  const asset = Array.isArray(release?.assets)
    ? release.assets.find((entry) => entry?.name === target.asset && Number.isSafeInteger(entry.id) && entry.id > 0)
    : undefined;
  if (!asset) throw new Error(`GitHub release ${target.repo}@${target.tag} has no valid asset ${target.asset}`);
  return `https://api.github.com/repos/${target.repo}/releases/assets/${asset.id}`;
}

export async function downloadAsset(target) {
  fs.mkdirSync(cacheRoot, { recursive: true });
  const cached = path.join(cacheRoot, `${target.tag}-${target.asset}`);
  if (fs.existsSync(cached)) return cached;

  const browserUrl = `https://github.com/${target.repo}/releases/download/${target.tag}/${target.asset}`;
  let url = browserUrl;
  const partial = `${cached}.partial`;
  process.stdout.write(`  fetching ${target.repo}@${target.tag} ${target.asset}\n`);

  for (let attempt = 1; attempt <= DOWNLOAD_ATTEMPTS; attempt += 1) {
    fs.rmSync(partial, { force: true });
    let response;
    try {
      response = await fetch(url, { redirect: 'follow', headers: { Accept: 'application/octet-stream' } });
    } catch (error) {
      await retryDownload(target, attempt, error instanceof Error ? error : new Error(String(error)));
      continue;
    }

    if (!response.ok) {
      await response.body?.cancel().catch(() => undefined);
      const error = new Error(`${url} returned ${response.status}`);
      if (!retryableStatus(response.status)) throw error;
      if (url === browserUrl && response.status >= HTTP_SERVER_ERROR && attempt < DOWNLOAD_ATTEMPTS) {
        try {
          url = await githubAssetApiUrl(target);
          process.stderr.write(`  ${target.asset}: retrying through the official GitHub release asset API\n`);
        } catch (cause) {
          // A failed lookup leaves the existing bounded browser-URL retry in place.
          process.stderr.write(
            `  GitHub asset API lookup failed: ${cause instanceof Error ? cause.message : String(cause)}\n`,
          );
        }
      }
      await retryDownload(target, attempt, error);
      continue;
    }

    try {
      await pipeline(response.body, fs.createWriteStream(partial));
      fs.renameSync(partial, cached);
      return cached;
    } catch (error) {
      fs.rmSync(partial, { force: true });
      await retryDownload(target, attempt, error instanceof Error ? error : new Error(String(error)));
    }
  }

  throw new Error(`${url} exhausted its download attempts`);
}

/**
 * Returns the temp directory and the root to read from inside it.
 *
 * These are two different paths and must stay separate: an archive with no
 * wrapping directory makes them equal, and deriving one from the other with
 * dirname then walks above the temp directory.
 */
function extract(archivePath, target) {
  const directory = fs.mkdtempSync(path.join(os.tmpdir(), 'po-runner-'));
  execFileSync('tar', ['xzf', archivePath, '-C', directory], { stdio: 'pipe' });
  return { directory, extractedRoot: path.join(directory, target.archiveRoot) };
}

function install(extractedRoot, target) {
  for (const [relative, expected] of Object.entries(target.files)) {
    const source = path.join(extractedRoot, target.sources?.[relative] ?? relative);
    if (!fs.existsSync(source)) throw new Error(`${target.asset} is missing ${source}`);

    // Verify before installing. A payload that fails here must not reach a
    // vendor directory, because the next step after this script is packing.
    const actual = sha256(source);
    if (actual !== expected) {
      throw new Error(`${target.package}/${relative}\n  expected ${expected}\n  received ${actual}`);
    }

    const destination = path.join(root, target.package, 'vendor', relative);
    fs.mkdirSync(path.dirname(destination), { recursive: true });
    fs.copyFileSync(source, destination);
    fs.chmodSync(destination, EXECUTABLE_MODE);
  }
}

async function main() {
  const check = process.argv.includes('--check');
  const force = process.argv.includes('--force');

  const missing = TARGETS.filter((target) => force || !isMaterialized(target));

  if (check) {
    if (missing.length === 0) {
      process.stdout.write(`Runner payloads verified: ${TARGETS.length} packages match their pinned checksums.\n`);
      return;
    }
    for (const target of missing) process.stderr.write(`missing or modified: ${target.package}\n`);
    process.stderr.write('Run: node scripts/fetch-runner-binaries.mjs\n');
    process.exitCode = 1;
    return;
  }

  if (missing.length === 0) {
    process.stdout.write(`Runner payloads already materialized: ${TARGETS.length} packages.\n`);
    return;
  }

  for (const target of missing) {
    const archivePath = await downloadAsset(target);
    const { directory, extractedRoot } = extract(archivePath, target);
    try {
      install(extractedRoot, target);
    } finally {
      fs.rmSync(directory, { recursive: true, force: true });
    }
    process.stdout.write(`  ok ${target.package}\n`);
  }
  process.stdout.write(`Materialized ${missing.length} Runner payload package(s).\n`);
}

// Importable: audit-workspace.mjs reads TARGETS so the checksums have one home.
const entry = process.argv[1];
if (entry && import.meta.url === pathToFileURL(entry).href) await main();
