// Antigravity home owned by the bridge. Its pi-bridge agent keeps only the
// built-in read_file, which Antigravity needs to show MCP tool images and
// videos; subagents, commands and writes are gone, so work runs through Pi.
// Global Antigravity rules, skills and MCP servers stay out of Pi sessions.

import { warn } from './debug.js';
import type { BridgeFileSystem } from './fs.js';
import { normalizeCatalogOptions, type SelectOption } from './models.js';

export const BRIDGE_AGENT = 'pi-bridge';
const SUMMARY_AGENT = 'pi-summary';
const APP_DATA = 'agy';
const TOKEN_FILE = 'antigravity-oauth-token';
const CATALOG_CACHE_FILE = 'catalog-v1.json';
const CATALOG_CACHE_VERSION = 1;

const AGENT_FILE = [
  '---',
  `name: ${BRIDGE_AGENT}`,
  'description: "Pi bridge: Pi tools plus read_file for images and video"',
  'tools:',
  '  - read_file',
  'excludeDefaultComponents: true',
  'mainAgent: true',
  '---',
  'Follow the appended system instructions exactly. Act through the Pi tools you are given.',
  '',
].join('\n');

export function bridgeHome(fs: Pick<BridgeFileSystem, 'join' | 'homedir'>, homeDir: string = fs.homedir()): string {
  return fs.join(homeDir, '.pi', 'agent', 'antigravity-bridge');
}

/** `agy acp` arguments that run the bridge agent from `home`. */
export function bridgeArgs(home: string, summary = false): string[] {
  // Without --process-per-session the custom agent also loses the session's MCP tools.
  return [
    'acp',
    '--gemini-dir',
    home,
    '--app-data-dir',
    APP_DATA,
    '--agent',
    summary ? SUMMARY_AGENT : BRIDGE_AGENT,
    '--process-per-session',
    '--include-default-customizations=false',
  ];
}

/** Write the agent and settings, and copy a file-stored Antigravity sign-in (keychain sign-ins need none). */
export function prepareHome(
  fs: Pick<
    BridgeFileSystem,
    'lstatSync' | 'readFileSync' | 'mkdirSync' | 'writeFileSync' | 'chmodSync' | 'join' | 'homedir'
  >,
  home: string,
  env: Record<string, string | undefined>,
  homeDir: string = fs.homedir(),
): void {
  const plugin = fs.join(home, 'config', 'plugins', BRIDGE_AGENT);
  writeIfChanged(fs, fs.join(plugin, 'plugin.json'), `${JSON.stringify({ name: BRIDGE_AGENT })}\n`);
  writeIfChanged(fs, fs.join(plugin, 'agents', `${BRIDGE_AGENT}.md`), AGENT_FILE);
  writeIfChanged(
    fs,
    fs.join(plugin, 'agents', SUMMARY_AGENT + '.md'),
    [
      '---',
      'name: ' + SUMMARY_AGENT,
      'description: "Pi text-only summary"',
      'tools: []',
      'excludeDefaultComponents: true',
      'mainAgent: true',
      '---',
      'Summarize the supplied conversation without using tools.',
      '',
    ].join('\n'),
  );
  writeIfChanged(
    fs,
    fs.join(home, APP_DATA, 'settings.json'),
    `${JSON.stringify({ toolPermission: 'request-review', agentMode: '' })}\n`,
  );
  const target = fs.join(home, APP_DATA, TOKEN_FILE);
  for (const dir of [env.ANTIGRAVITY_CLI_HOME, env.AGY_HOME, fs.join(homeDir, '.gemini', 'antigravity-cli')]) {
    if (!dir) continue;
    const source = fs.join(dir, TOKEN_FILE);
    const found = regularFile(fs, source);
    if (!found) continue;
    // A newer copy here means agy refreshed it in this home; keep that one.
    if ((regularFile(fs, target)?.mtimeMs ?? -1) < found.mtimeMs) {
      fs.mkdirSync(fs.join(home, APP_DATA), { recursive: true, mode: 0o700 });
      fs.writeFileSync(target, fs.readFileSync(source), { mode: 0o600 });
      fs.chmodSync(target, 0o600);
    }
    return;
  }
}

/** Delete one closed session's conversation, brain and annotation files. */
// NOTE: agy/log (about 40 KB per process) and agy/implicit (not keyed by session) still grow;
// sweep them at startup if the home ever gets large.
export function removeSessionArtifacts(
  fs: Pick<BridgeFileSystem, 'lstatSync' | 'rmSync' | 'join'>,
  home: string,
  sessionId: string,
): void {
  if (!/^[\w-]+$/.test(sessionId)) return;
  const appData = fs.join(home, APP_DATA);
  for (const [dir, names] of [
    ['conversations', [`${sessionId}.db`, `${sessionId}.db-wal`, `${sessionId}.db-shm`]],
    ['brain', [sessionId]],
    ['annotations', [`${sessionId}.pbtxt`]],
  ] as const) {
    // Never follow a replaced directory out of the bridge home.
    if (!fs.lstatSync(fs.join(appData, dir))?.isDirectory()) continue;
    for (const name of names) fs.rmSync(fs.join(appData, dir, name), { recursive: true, force: true });
  }
}

/** Read the cached model catalog written for the standard bridge profile, if valid. */
export function readCatalogCache(
  fs: Pick<BridgeFileSystem, 'lstatSync' | 'readFileSync' | 'join'>,
  home: string,
): SelectOption[] | undefined {
  const target = fs.join(home, CATALOG_CACHE_FILE);
  try {
    if (!regularFile(fs, target)) return undefined;
    const parsed: unknown = JSON.parse(fs.readFileSync(target, 'utf8'));
    if (
      typeof parsed !== 'object' ||
      parsed === null ||
      Array.isArray(parsed) ||
      (parsed as { version?: unknown }).version !== CATALOG_CACHE_VERSION
    ) {
      return undefined;
    }
    const models = normalizeCatalogOptions((parsed as { models?: unknown }).models);
    return models.length > 0 ? models : undefined;
  } catch (error) {
    warn('failed to read model catalog cache', error);
    return undefined;
  }
}

/** False means persistence failed. The live catalog remains usable without a cache. */
export function writeCatalogCache(
  fs: Pick<
    BridgeFileSystem,
    'lstatSync' | 'readFileSync' | 'mkdirSync' | 'writeFileSync' | 'chmodSync' | 'renameSync' | 'rmSync' | 'join'
  >,
  home: string,
  models: readonly SelectOption[],
): boolean {
  const normalized = normalizeCatalogOptions(models);
  if (normalized.length === 0) return true;
  const target = fs.join(home, CATALOG_CACHE_FILE);
  const content = `${JSON.stringify({ version: CATALOG_CACHE_VERSION, models: normalized })}\n`;
  try {
    if (regularFile(fs, target) && fs.readFileSync(target, 'utf8') === content) return true;
  } catch (error) {
    warn('failed to read existing model catalog cache before rewrite', error);
  }
  const tmp = fs.join(home, `.catalog-v1.${globalThis.crypto.randomUUID()}.tmp`);
  try {
    fs.mkdirSync(home, { recursive: true, mode: 0o700 });
    fs.writeFileSync(tmp, content, { flag: 'wx', mode: 0o600 });
    fs.chmodSync(tmp, 0o600);
    fs.renameSync(tmp, target);
  } catch (error) {
    let cleanupError: unknown;
    try {
      fs.rmSync(tmp, { force: true });
    } catch (err) {
      cleanupError = err;
    }
    warn('failed to write model catalog cache', error, ...(cleanupError ? ['cleanup failed:', cleanupError] : []));
    return false;
  }
  return true;
}

function regularFile(fs: Pick<BridgeFileSystem, 'lstatSync'>, path: string) {
  const stat = fs.lstatSync(path);
  return stat?.isFile() && stat.size > 0 ? stat : undefined;
}

function writeIfChanged(
  fs: Pick<BridgeFileSystem, 'lstatSync' | 'readFileSync' | 'mkdirSync' | 'writeFileSync' | 'join'>,
  path: string,
  content: string,
): void {
  if (regularFile(fs, path) && fs.readFileSync(path, 'utf8') === content) return;
  fs.mkdirSync(fs.join(path, '..'), { recursive: true, mode: 0o700 });
  fs.writeFileSync(path, content);
}
