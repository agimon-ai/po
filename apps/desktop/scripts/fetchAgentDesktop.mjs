import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { chmod, mkdir, mkdtemp, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import process from 'node:process';
import { fileURLToPath } from 'node:url';

import { assertSupportedDesktopTarget } from '@agimon-ai/po-runtime-bundle/desktopTarget';

const version = 'v1.3.1';
const repo = 'vercel-labs/agent-desktop';
const archiveUrl = `https://github.com/${repo}/releases/download/${version}/agent-desktop-${version}-aarch64-apple-darwin.tar.gz`;
const archiveHash = '9b7b7cfc74892eab46c2c85d6cb7dc4863bf8dab0a222cfcfb8ae4604c69c86c';
const licenseUrl = `https://raw.githubusercontent.com/${repo}/${version}/LICENSE`;
const files = {
  'agent-desktop': '9a6b0829736a486da532a9d1ceed1e07192fa8967326c7b27125646adab6baf7',
  'agent-desktop-macos-helper': '87348178e546974ee0f96b74dd03410f61f4972cae5eb5fbd36bf04d2cb50a42',
  'agent-desktop.LICENSE': 'cfc7749b96f63bd31c3c42b5c471bf756814053e847c10f3eb003417bc523d30',
};

function verify(content, expected, label) {
  const actual = createHash('sha256').update(content).digest('hex');
  if (actual !== expected) throw new Error(`SHA-256 mismatch for ${label}.`);
}

async function check(directory) {
  for (const [name, hash] of Object.entries(files)) verify(await readFile(path.join(directory, name)), hash, name);
}

async function download(url, destination, maxBytes) {
  execFileSync('curl', [
    '--fail',
    '--silent',
    '--show-error',
    '--location',
    '--max-time',
    '60',
    '--max-filesize',
    String(maxBytes),
    '--output',
    destination,
    url,
  ]);
}

if (assertSupportedDesktopTarget() === 'darwin-arm64') {
  const output = fileURLToPath(new URL('../build/agent-desktop', import.meta.url));
  if (process.argv.includes('--check')) {
    await check(output);
  } else {
    const ready = await check(output).then(
      () => true,
      () => false,
    );
    if (!ready) {
      await mkdir(path.dirname(output), { recursive: true });
      const temp = await mkdtemp(`${output}-`);
      try {
        const archive = path.join(temp, 'release.tgz');
        await download(archiveUrl, archive, 3 * 1024 * 1024);
        verify(await readFile(archive), archiveHash, `agent-desktop ${version} archive`);
        for (const name of ['agent-desktop', 'agent-desktop-macos-helper']) {
          // Read named entries to stdout so tar never chooses filesystem paths or permissions.
          const content = execFileSync('tar', ['-xOf', archive, name], { maxBuffer: 8 * 1024 * 1024 });
          const destination = path.join(temp, name);
          await writeFile(destination, content, { mode: 0o755 });
          await chmod(destination, 0o755);
        }
        await download(licenseUrl, path.join(temp, 'agent-desktop.LICENSE'), 32 * 1024);
        await check(temp);
        await rm(archive);
        await rm(output, { recursive: true, force: true });
        await rename(temp, output);
      } finally {
        await rm(temp, { recursive: true, force: true });
      }
    }
  }
}
