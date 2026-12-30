import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { assertSupportedDesktopTarget } from './desktopTarget.mjs';

// One pinned commit for the host binary and the iOS CTailcat.xcframework; bump both together.
const VERSION = '0.8.0';
const COMMIT = 'b9491c13c63925af4119aca70bd21b1691ff3d5b';
// Tailcat publishes no macOS binary, so darwin builds from the pinned commit (go.sum verifies modules).
const TARGETS = {
  'darwin-arm64': { source: true },
  'linux-x64': {
    asset: `tailcat_${VERSION}_linux_amd64.tar.gz`,
    sha256: '46a243659c28249f42702ecad4af136a388d5c8f7a77a7eaaa77f98495d5ba61',
  },
  'linux-arm64': {
    asset: `tailcat_${VERSION}_linux_arm64.tar.gz`,
    sha256: '15146751ae42730c93fa13ebf609c462c8d167bcfda0b67f8f9c337eb4981e99',
  },
};
const LICENSE_SHA256 = 'a7ca6186a7963a0a60740f6047760eecd7a0234e8c38bd7e1e0bbcb324bda45b';

function digest(contents) {
  return createHash('sha256').update(contents).digest('hex');
}

async function download(url, expectedDigest) {
  const response = await fetch(url, { redirect: 'follow' });
  if (!response.ok) throw new Error(`Could not download ${url}: HTTP ${String(response.status)}`);
  const contents = Buffer.from(await response.arrayBuffer());
  const actualDigest = digest(contents);
  if (actualDigest !== expectedDigest) {
    throw new Error(`Checksum mismatch for ${url}: expected ${expectedDigest}, received ${actualDigest}`);
  }
  return contents;
}

function buildFromSource(binaryPath) {
  const checkout = fs.mkdtempSync(path.join(os.tmpdir(), 'po-tailcat-'));
  try {
    const git = (...args) => execFileSync('git', args, { cwd: checkout, encoding: 'utf8' }).trim();
    git('init', '--quiet');
    git('fetch', '--quiet', '--depth=1', 'https://github.com/tailscale/tailcat.git', COMMIT);
    git('checkout', '--quiet', 'FETCH_HEAD');
    const head = git('rev-parse', 'HEAD');
    if (head !== COMMIT) throw new Error(`tailcat checkout is ${head}, expected ${COMMIT}`);
    const tags = fs.readFileSync(path.join(checkout, 'build-tags.txt'), 'utf8').trim();
    try {
      execFileSync(
        'go',
        [
          'build',
          '-trimpath',
          '-buildvcs=false',
          `-tags=${tags}`,
          '-ldflags',
          `-s -w -X main.version=v${VERSION}`,
          '-o',
          binaryPath,
          './cmd/tailcat',
        ],
        {
          cwd: checkout,
          env: { ...process.env, CGO_ENABLED: '0', GOFLAGS: '-mod=readonly' },
          stdio: 'inherit',
        },
      );
    } catch (error) {
      if (error.code === 'ENOENT') throw new Error('Bundling tailcat for macOS needs the Go toolchain on PATH.');
      throw error;
    }
  } finally {
    fs.rmSync(checkout, { recursive: true, force: true });
  }
}

const targetName = assertSupportedDesktopTarget();
const target = TARGETS[targetName];
if (target === undefined) throw new Error(`Po Desktop has no tailcat payload for ${targetName}.`);

const packageRoot = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
// Same output root as bundle.mjs, so the binary lands beside the staged runtime.
const runtimeRoot = process.env.PO_RUNTIME_OUT_DIR
  ? path.resolve(process.env.PO_RUNTIME_OUT_DIR)
  : path.join(packageRoot, 'build', 'runtime');
const outputDirectory = path.join(runtimeRoot, 'vendor', 'tailcat');
const binaryPath = path.join(outputDirectory, 'tailcat');

fs.mkdirSync(outputDirectory, { recursive: true });
if (target.source) {
  buildFromSource(binaryPath);
} else {
  const archivePath = path.join(outputDirectory, target.asset);
  fs.writeFileSync(
    archivePath,
    await download(`https://github.com/tailscale/tailcat/releases/download/v${VERSION}/${target.asset}`, target.sha256),
  );
  try {
    execFileSync('tar', ['-xzf', archivePath, '-C', outputDirectory, 'tailcat'], { stdio: 'inherit' });
  } finally {
    fs.rmSync(archivePath, { force: true });
  }
}
fs.chmodSync(binaryPath, 0o755);

const license = await download(`https://raw.githubusercontent.com/tailscale/tailcat/${COMMIT}/LICENSE`, LICENSE_SHA256);
fs.writeFileSync(path.join(outputDirectory, 'LICENSE'), license);
fs.writeFileSync(path.join(outputDirectory, 'VERSION'), `${VERSION} ${COMMIT}\n`);
console.log(`[po-desktop] bundled tailcat ${VERSION} for ${targetName}`);
