import { createHash } from 'node:crypto';
import { readFile } from 'node:fs/promises';

import { describe, expect, it } from 'vitest';

import {
  CLOAKBROWSER_VERSION,
  CONTAINER_CLOAK_BINARY,
  PLAYWRIGHT_CORE_VERSION,
  sandboxDockerfile,
} from '../../../src/services/sandboxImage';
import { sandboxImageTag } from '../../../src/services/sandboxImageTag';

const browseToolManifest = new URL('../../../../../../packages/tooling/browse-tool/package.json', import.meta.url);

describe('sandboxImageTag', () => {
  it('names the image by a digest of its definition only', async () => {
    const text = 'FROM a\r\n# é 🌐\n';
    expect(await sandboxImageTag(text)).toBe(
      'po-sandbox:' + createHash('sha256').update(text).digest('hex').slice(0, 16),
    );
    expect(await sandboxImageTag(sandboxDockerfile('1.2.3'))).toMatch(/^po-sandbox:[0-9a-f]{16}$/);
    expect(await sandboxImageTag(sandboxDockerfile('1.2.3'))).not.toBe(
      await sandboxImageTag(sandboxDockerfile('1.2.4')),
    );
  });

  it('changes when the definition changes, so an edited Dockerfile rebuilds', async () => {
    expect(await sandboxImageTag('FROM a')).not.toBe(await sandboxImageTag('FROM b'));
  });
});

describe('sandboxDockerfile', () => {
  const dockerfile = sandboxDockerfile('1.2.3');
  const finalStage = dockerfile.slice(dockerfile.lastIndexOf('\nFROM '));

  it('builds on node 24 with git, procps (sync spawns ps), ripgrep, certificates and corepack', () => {
    expect(dockerfile).toContain('FROM node:24-bookworm-slim AS cloak-build');
    expect(finalStage).toContain('FROM node:24-bookworm-slim\n');
    for (const name of ['git', 'procps', 'ripgrep', 'ca-certificates']) expect(finalStage).toContain(` ${name} `);
    expect(finalStage).toContain('corepack enable');
  });

  it('makes the home and the volume seed folders world-writable for any container user', () => {
    expect(finalStage).toContain('RUN mkdir -p -m 1777 /po-home /po-home/tmp /po-volumes/runtime /po-volumes/git');
  });

  it('installs the Chromium libraries and Latin, emoji, CJK and Thai fonts', () => {
    for (const name of ['libnss3', 'libgbm1', 'libasound2', 'libxkbcommon0', 'libatk-bridge2.0-0'])
      expect(finalStage).toContain(name);
    for (const name of [
      'fonts-liberation',
      'fonts-noto-color-emoji',
      'fonts-ipafont-gothic',
      'fonts-wqy-zenhei',
      'fonts-tlwg-loma-otf',
    ])
      expect(finalStage).toContain(name);
  });

  it('bakes cloak root-owned at /opt/cloak from cloakbrowser`s own download and points cloakbrowser at it', () => {
    expect(dockerfile).toContain(`npm install --no-audit --no-fund cloakbrowser@${CLOAKBROWSER_VERSION}`);
    expect(dockerfile).toContain('ensureBinary()');
    expect(dockerfile).toContain(`ln -s "$BIN" ${CONTAINER_CLOAK_BINARY}`);
    expect(dockerfile).toContain('chown -R root:root /opt/cloak');
    expect(dockerfile).toContain('chmod -R go-w /opt/cloak');
    expect(finalStage).toContain('COPY --from=cloak-build /opt/cloak /opt/cloak');
    expect(finalStage).toContain(
      `ENV CLOAKBROWSER_BINARY_PATH=${CONTAINER_CLOAK_BINARY} CLOAKBROWSER_AUTO_UPDATE=false`,
    );
    // Only /opt/cloak leaves the build stage: no npm install of cloakbrowser in the final image.
    expect(finalStage).not.toContain('cloakbrowser@');
  });

  it('leaves out xvfb, unzip, any engine CLI and the old sandbox marker', () => {
    for (const absent of ['xvfb', 'unzip', 'docker', 'podman', 'PO_SANDBOX', 'nano'])
      expect(dockerfile).not.toContain(absent);
  });

  it('installs the exact public CLI and verifies po-server exists', () => {
    expect(finalStage).toContain('--registry=https://registry.npmjs.org');
    expect(finalStage).toContain('@agimon-ai/po-cli@1.2.3 && command -v po-server');
    expect(sandboxDockerfile('0.0.0-alpha.189')).toContain('@agimon-ai/po-cli@0.0.0-alpha.189');
  });

  it.each(['', 'latest', '^1.2.3', '1.2', '1.2.3 && echo no', '1.2.3\n'])('rejects non-exact pins: %j', (version) => {
    expect(() => sandboxDockerfile(version)).toThrow('exact Po CLI version');
  });

  it('pins the same playwright-core as browse-tool', async () => {
    const manifest = JSON.parse(await readFile(browseToolManifest, 'utf8')) as { dependencies: Record<string, string> };
    expect(manifest.dependencies['playwright-core']).toBe(PLAYWRIGHT_CORE_VERSION);
  });
});
