/** Credential-free downloader for the pinned sandbox binary. Host Browse uses the licensed SDK separately. */
export const CLOAKBROWSER_VERSION = '0.6.3';
/** The playwright-core release cloakbrowser loads beside it in the build stage; matches browse-tool's pin. */
export const PLAYWRIGHT_CORE_VERSION = '1.65.2';
/** The baked browser, the same path on x64 and arm64. */
export const CONTAINER_CLOAK_BINARY = '/opt/cloak/chrome';
/** The container's home, a per-workspace named volume. */
export const CONTAINER_HOME = '/po-home';
export const CONTAINER_TMPDIR = `${CONTAINER_HOME}/tmp`;
/**
 * World-writable image folders a new named volume is first mounted on, so it copies their mode: the runtime and git
 * volumes then accept any container user once they are mounted over `P/runtime` and `P/git`.
 */
export const CONTAINER_VOLUME_SEED = '/po-volumes';

const BASE_IMAGE = 'node:24-bookworm-slim';
const CLOAK_CACHE = '/opt/cloak/cache';

/** Chromium's runtime libraries, from Playwright's Debian 12 list. */
const CHROMIUM_LIBRARIES = [
  'libasound2',
  'libatk-bridge2.0-0',
  'libatk1.0-0',
  'libatspi2.0-0',
  'libcairo2',
  'libcups2',
  'libdbus-1-3',
  'libdrm2',
  'libgbm1',
  'libglib2.0-0',
  'libnspr4',
  'libnss3',
  'libpango-1.0-0',
  'libx11-6',
  'libxcb1',
  'libxcomposite1',
  'libxdamage1',
  'libxext6',
  'libxfixes3',
  'libxkbcommon0',
  'libxrandr2',
];

/**
 * Latin, emoji, Japanese and Chinese, and Thai, with unifont as the last resort.
 * ponytail: Korean and fuller CJK coverage need a `fonts-noto-cjk` layer (about 60 MB); add it if pages render boxes.
 */
const FONTS = [
  'fontconfig',
  'libfreetype6',
  'fonts-liberation',
  'fonts-freefont-ttf',
  'fonts-noto-color-emoji',
  'fonts-ipafont-gothic',
  'fonts-wqy-zenhei',
  'fonts-tlwg-loma-otf',
  'fonts-unifont',
];

/**
 * The workspace image carries tools, the headless browser, and the exact public Po CLI release.
 *
 * The browser comes from cloakbrowser's own download in a build stage, checked against its signed checksums, and
 * only `/opt/cloak` reaches the final stage, root-owned and not writable by anyone else. cloakbrowser reads
 * `CLOAKBROWSER_BINARY_PATH` from the process environment only, so it is an image constant: without it the
 * runtime would download a second browser into the home volume.
 *
 * `procps` is there because sync spawns `ps`.
 *
 * Not in the image, on purpose: xvfb (headless only), unzip (Chrome for Testing is not used), and any container
 * engine CLI or socket.
 */
export function isSandboxCliVersion(version: string): boolean {
  // An exact release or prerelease, never an npm tag, range, or shell expression.
  return (
    version === version.trim() &&
    /^(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)\.(?:0|[1-9]\d*)(?:-[0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*)?$/u.test(version)
  );
}

export function sandboxDockerfile(version: string): string {
  if (!isSandboxCliVersion(version)) throw new Error('The sandbox needs an exact Po CLI version.');
  return [
    `FROM ${BASE_IMAGE} AS cloak-build`,
    'RUN apt-get update \\',
    '  && apt-get install -y --no-install-recommends ca-certificates \\',
    '  && rm -rf /var/lib/apt/lists/*',
    'WORKDIR /build',
    `RUN npm init -y >/dev/null && npm install --no-audit --no-fund cloakbrowser@${CLOAKBROWSER_VERSION} playwright-core@${PLAYWRIGHT_CORE_VERSION}`,
    `ENV CLOAKBROWSER_CACHE_DIR=${CLOAK_CACHE}`,
    `RUN node -e "import('cloakbrowser').then((m) => m.ensureBinary())" \\`,
    `  && BIN=$(find ${CLOAK_CACHE} -type f \\( -name chrome -o -name chromium \\) | head -1) \\`,
    '  && test -n "$BIN" \\',
    `  && ln -s "$BIN" ${CONTAINER_CLOAK_BINARY} \\`,
    '  && chown -R root:root /opt/cloak \\',
    '  && chmod -R go-w /opt/cloak',
    '',
    `FROM ${BASE_IMAGE}`,
    'RUN apt-get update \\',
    '  && apt-get install -y --no-install-recommends \\',
    '    ca-certificates git procps ripgrep \\',
    `    ${CHROMIUM_LIBRARIES.join(' ')} \\`,
    `    ${FONTS.join(' ')} \\`,
    '  && rm -rf /var/lib/apt/lists/* \\',
    '  && fc-cache -f \\',
    '  && corepack enable',
    `RUN npm install --global --registry=https://registry.npmjs.org --no-audit --no-fund @agimon-ai/po-cli@${version} && command -v po-server`,
    'COPY --from=cloak-build /opt/cloak /opt/cloak',
    '# World-writable so a new volume, which copies the folder it is first mounted on, accepts any host user id.',
    `RUN mkdir -p -m 1777 ${CONTAINER_HOME} ${CONTAINER_TMPDIR} ${CONTAINER_VOLUME_SEED}/runtime ${CONTAINER_VOLUME_SEED}/git`,
    `ENV CLOAKBROWSER_BINARY_PATH=${CONTAINER_CLOAK_BINARY} CLOAKBROWSER_AUTO_UPDATE=false CLOAKBROWSER_SUPPRESS_FONT_WARNING=1 HOME=${CONTAINER_HOME} TMPDIR=${CONTAINER_TMPDIR}`,
    '',
  ].join('\n');
}
