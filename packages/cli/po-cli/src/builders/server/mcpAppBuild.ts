import { BACKGROUND_CONTEXT, type FileSystem, getOrThrow, pathExists } from '@agimon-ai/po-core/platform';
import { Hex } from 'effect/encoding';

import { cliHost } from '../../bin/hostBootstrap';
import { bundleMcpApp, mcpAppInputs, type McpAppSource } from './mcpApp';
import type { McpPluginCandidate } from './mcpBundle';
import { snapshotFiles, statSignature } from './packageUrl';

export interface McpAppBuild {
  readonly key: string;
  readonly file: string;
  readonly html: string;
  readonly sha256: string;
}

export interface McpAppBuildInput {
  readonly files?: FileSystem;
  readonly poHome: string;
  readonly candidates: readonly McpPluginCandidate[];
  /** Test seam; defaults to `bundleMcpApp`. */
  readonly bundle?: typeof bundleMcpApp;
}

async function widgetSources(candidates: readonly McpPluginCandidate[], files: FileSystem): Promise<McpAppSource[]> {
  const sources: McpAppSource[] = [];
  for (const { declaration } of candidates) {
    if (!declaration.ui || declaration.ui.widgets.length === 0) continue;
    const root = getOrThrow(await files.canonicalPath(declaration.packageDir, BACKGROUND_CONTEXT));
    const file = getOrThrow(
      await files.canonicalPath(cliHost.path.resolve(root, declaration.ui.dist), BACKGROUND_CONTEXT),
    );
    const relative = cliHost.path.relative(root, file);
    if (relative === '..' || relative.startsWith(`..${cliHost.path.sep}`) || cliHost.path.isAbsolute(relative))
      throw new Error(`MCP UI entry escapes package: ${declaration.packageName}`);
    sources.push({ file, widgets: declaration.ui.widgets });
  }
  return sources;
}

/** Content key over every widget package's files, so any source change moves it. */
export async function mcpAppKey(
  candidates: readonly McpPluginCandidate[],
  inputs?: readonly string[],
  files: FileSystem = cliHost.files(),
): Promise<string | undefined> {
  const encoder = new TextEncoder();
  const sha256 = (value: string | Uint8Array): Uint8Array => {
    const digest = cliHost.hostCrypto.sha256Sync?.(typeof value === 'string' ? encoder.encode(value) : value);
    if (!digest) throw new Error('SHA-256 is unavailable.');
    return digest;
  };
  const chunks: Uint8Array[] = [];
  let any = false;
  for (const { declaration } of candidates) {
    if (!declaration.ui || declaration.ui.widgets.length === 0) continue;
    any = true;
    const root = getOrThrow(await files.canonicalPath(declaration.packageDir, BACKGROUND_CONTEXT));
    const entry = cliHost.path.resolve(root, declaration.ui.dist);
    chunks.push(encoder.encode(`${declaration.packageName}\0${root}\0${declaration.ui.widgets.join(',')}\0`));
    chunks.push(encoder.encode(await statSignature(root, await snapshotFiles(root, entry, files), files)));
    chunks.push(encoder.encode('\n'));
  }
  if (!any) return undefined;
  for (const file of [...(inputs ?? (await mcpAppInputs())), import.meta.filename].sort()) {
    chunks.push(encoder.encode(`${file}\0`));
    chunks.push(sha256(getOrThrow(await files.readBinaryFile(file, BACKGROUND_CONTEXT))));
  }
  const concatBytes = (chunks: readonly Uint8Array[]): Uint8Array => {
    const total = chunks.reduce((sum, chunk) => sum + chunk.byteLength, 0);
    const result = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      result.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return result;
  };
  return Hex.encode(sha256(concatBytes(chunks))).slice(0, 32);
}

function mcpAppFile(poHome: string, key: string): string {
  return cliHost.path.join(poHome, 'build', 'mcp-app', key, 'index.html');
}

// A published build never changes, so every session shares one copy of its HTML (about 1.7 MB).
// Rebuilds publish new keys, so only the most recent few stay cached.
const loadedBuilds = new Map<string, McpAppBuild>();

async function loadedBuild(key: string, file: string, files: FileSystem): Promise<McpAppBuild> {
  const cached = loadedBuilds.get(file);
  if (cached !== undefined) return cached;
  const html = getOrThrow(await files.readTextFile(file, BACKGROUND_CONTEXT));
  const htmlDigest = cliHost.hostCrypto.sha256Sync?.(new TextEncoder().encode(html));
  if (!htmlDigest) throw new Error('SHA-256 is unavailable.');
  const build = { key, file, html, sha256: Hex.encode(htmlDigest) };
  loadedBuilds.set(file, build);
  const [oldest] = loadedBuilds.keys();
  if (loadedBuilds.size > 4 && oldest !== undefined) loadedBuilds.delete(oldest);
  return build;
}

/**
 * Keys by candidate list. The bundler hands every session of a root the same list until a sync or watched change
 * invalidates it, so sessions opening together hash the widget packages once instead of once each.
 */
const keysByCandidates = new WeakMap<readonly McpPluginCandidate[], Promise<string | undefined>>();

function sharedMcpAppKey(candidates: readonly McpPluginCandidate[], files: FileSystem): Promise<string | undefined> {
  let key = keysByCandidates.get(candidates);
  if (key === undefined) {
    key = mcpAppKey(candidates, undefined, files);
    keysByCandidates.set(candidates, key);
    // A failed read is retried by the next session rather than remembered.
    key.catch(() => {
      if (keysByCandidates.get(candidates) === key) keysByCandidates.delete(candidates);
    });
  }
  return key;
}

/** Reads sync's build without building. A session opened before sync can read the same immutable key once published. */
export async function readMcpAppBuild(
  input: Pick<McpAppBuildInput, 'poHome' | 'candidates' | 'files'>,
): Promise<
  { key: string; build: McpAppBuild } | { key: string; build?: undefined; readHtml: () => Promise<string> } | undefined
> {
  const files = input.files ?? cliHost.files(input.poHome);
  const key = await sharedMcpAppKey(input.candidates, files);
  if (key === undefined) return undefined;
  const file = mcpAppFile(input.poHome, key);
  try {
    return { key, build: await loadedBuild(key, file, files) };
  } catch (error) {
    if (error instanceof Error && 'code' in error && error.code === 'not_found') {
      return { key, readHtml: async () => (await loadedBuild(key, file, files)).html };
    }
    throw error;
  }
}

/** Builds into a temporary sibling and atomically publishes the immutable HTML. */
export async function ensureMcpAppBuild(input: McpAppBuildInput): Promise<McpAppBuild | undefined> {
  const files = input.files ?? cliHost.files(input.poHome);
  const key = await mcpAppKey(input.candidates, undefined, files);
  if (key === undefined) return undefined;
  const file = mcpAppFile(input.poHome, key);
  const directory = cliHost.path.dirname(file);
  const parent = cliHost.path.dirname(directory);
  if (!(await pathExists(files, file, BACKGROUND_CONTEXT))) {
    getOrThrow(await files.createDir(parent, { recursive: true }, BACKGROUND_CONTEXT));
    const temporary = cliHost.path.join(parent, `.${key}-${globalThis.crypto.randomUUID()}`);
    getOrThrow(await files.createDir(temporary, undefined, BACKGROUND_CONTEXT));
    try {
      const built = await (input.bundle ?? bundleMcpApp)(await widgetSources(input.candidates, files), temporary);
      if (built === undefined) return undefined;
      getOrThrow(
        await files.writeFile(
          cliHost.path.join(temporary, 'index.html'),
          getOrThrow(await files.readBinaryFile(cliHost.path.join(temporary, built.file), BACKGROUND_CONTEXT)),
          BACKGROUND_CONTEXT,
        ),
      );
      try {
        getOrThrow(await files.renameFile(temporary, directory, BACKGROUND_CONTEXT));
      } catch (error) {
        // A concurrent build of the same key already published it.
        if (!(await pathExists(files, file, BACKGROUND_CONTEXT))) throw error;
      }
    } finally {
      getOrThrow(await files.remove(temporary, { recursive: true, force: true }, BACKGROUND_CONTEXT));
    }
  }
  return loadedBuild(key, file, files);
}
