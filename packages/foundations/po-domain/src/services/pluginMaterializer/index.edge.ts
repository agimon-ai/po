import {
  type GitPluginSource,
  isRemotePluginSource,
  type NpmPluginSource,
  type PluginEntry,
  pluginDirectoryForSource,
} from '@agimon-ai/po-config/domains';
import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import type { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import { fetchVerifiedPluginArchive, verifiedArchiveFiles } from '@agimon-ai/po-core/verifiedArchive';
import type { Context, Path } from 'effect';

import type { PluginContent } from './content';
export interface PluginSourceMaterializers {
  git: (source: GitPluginSource, workspace: string) => Promise<string>;
  npm: (source: NpmPluginSource, workspace: string) => Promise<string>;
}

export interface PluginMaterializerOptions {
  content?: PluginContent;
  materializers?: Partial<PluginSourceMaterializers>;
  fs?: FileSystem;
  path?: Path.Path;
  readOrigin?: () => Promise<string | null>;
  homeDirectory?: string;
  environment?: Readonly<Record<string, string | undefined>>;
  fetch?: typeof fetch;
  signal?: AbortSignal;
  invocation?: Context.Service.Shape<typeof PoInvocation>;
}

const io = BACKGROUND_CONTEXT;
const CACHE = '.po-cloud-archive';
const MAX_ARCHIVE = 512 * 1024;
const MAX_FILE = 256 * 1024;
const MAX_TEXT = 4 * 1024 * 1024;
const ARCHIVE_LIMITS = { archiveBytes: MAX_ARCHIVE, expandedBytes: 8 * 1024 * 1024, fileBytes: MAX_FILE, entries: 256 };
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: false });

/** Cloud agent packages supply text resources only, never shell hooks, MCP configuration or code. */
function cloudAgentFiles(files: ReadonlyMap<string, Uint8Array>): Map<string, Uint8Array> {
  const admitted = new Map<string, Uint8Array>();
  let total = 0;
  for (const [name, bytes] of files) {
    if (
      /^(?:\.mcp\.json|mcp\.json|hooks\/hooks\.json)$/u.test(name) ||
      /^codemode\/.+\.(?:[cm]?[jt]s|json)$/u.test(name)
    )
      throw new Error(
        'Cloud agent plugins do not support hooks, MCP configuration or code-mode scripts. Prepare a skills-and-agents-only release before review. Desktop packages are unchanged.',
      );
    if (/^\.(?:claude|codex|cursor)-plugin\/plugin\.json$/u.test(name)) {
      const manifest = JSON.parse(decoder.decode(bytes)) as Record<string, unknown>;
      if (manifest.hooks || manifest.mcpServers || manifest.mcp)
        throw new Error(
          'Cloud agent manifest declares unsupported hooks or MCP configuration. Prepare a skills-and-agents-only release before review.',
        );
    }
    if (
      name !== 'package.json' &&
      !/^\.(?:claude|codex|cursor)-plugin\/plugin\.json$/u.test(name) &&
      !/^(?:skills|agents)\/.+\.md$/u.test(name)
    )
      continue;
    total += bytes.byteLength;
    if (bytes.byteLength > MAX_FILE || total > MAX_TEXT || admitted.size >= 256)
      throw new Error('Cloud agent resources exceed the file, count or aggregate limit.');
    decoder.decode(bytes);
    admitted.set(name, bytes);
  }
  return admitted;
}

/** Installs pinned text resources through the injected filesystem. No upm, process or Node filesystem is used. */
export async function materializePluginEntries(
  entries: readonly PluginEntry[],
  options: PluginMaterializerOptions = {},
): Promise<PluginEntry[]> {
  const result: PluginEntry[] = [];
  let aggregate = 0;
  for (const entry of entries) {
    if (!entry.source || !isRemotePluginSource(entry.source)) {
      result.push(entry);
      continue;
    }
    const source = entry.source;
    const { fs, path } = options;
    if (source.type !== 'npm' || !source.integrity || !source.version || !source.registry || !fs || !path)
      throw new Error(
        `Remote plugin ${entry.name ?? entry.directory} needs a pinned npm source and cloud filesystem on the edge.`,
      );
    if (!options.homeDirectory) throw new Error('Cloud plugin installation needs an admitted home directory.');
    const origin = await options.readOrigin?.();
    if (!origin) throw new Error('Host marketplace authority is unavailable.');
    if (source.registry !== `${origin}/registry`)
      throw new Error('Cloud plugin registry is not admitted by this host.');
    const directory = pluginDirectoryForSource(
      source,
      poHomeDirectory(options.homeDirectory, options.environment ?? {}, path),
      path,
    );
    if (entry.directory !== directory) throw new Error('Cloud plugin cache directory does not match its source.');
    const cache = path.join(directory, CACHE);
    const saved = await fs.readTextFile(cache, io);
    let bytes: Uint8Array;
    let files: ReadonlyMap<string, Uint8Array>;
    if (saved.ok) {
      if (saved.value.length > Math.ceil(MAX_ARCHIVE / 3) * 4) throw new Error('Cloud agent archive exceeds limit.');
      bytes = Uint8Array.from(atob(saved.value), (value) => value.charCodeAt(0));
      files = await (options.content?.archive ?? verifiedArchiveFiles)(bytes, source.integrity, ARCHIVE_LIMITS);
      const manifest = JSON.parse(decoder.decode(files.get('package.json')!)) as { name: string; version: string };
      if (manifest.name !== source.package || manifest.version !== source.version)
        throw new Error('Cloud agent package identity mismatch.');
    } else {
      if (saved.error.code !== 'not_found') throw saved.error;
      const downloaded = await fetchVerifiedPluginArchive({
        registry: source.registry,
        name: source.package,
        version: source.version,
        integrity: source.integrity,
        fetch: options.fetch ?? fetch,
        signal: options.signal,
        limits: ARCHIVE_LIMITS,
      });
      bytes = downloaded.bytes;
      files = downloaded.files;
    }
    // ponytail: cloud agent archives cap at 512 KiB to keep the verified cache inside one DO row. Use R2 for larger packages.
    if (bytes.byteLength > MAX_ARCHIVE) throw new Error('Cloud agent archive exceeds 512 KiB.');
    const text = cloudAgentFiles(files);
    aggregate += Math.ceil(bytes.byteLength / 3) * 4;
    for (const content of text.values()) aggregate += content.byteLength;
    if (aggregate > MAX_TEXT)
      throw new Error(
        'Selected cloud agent plugins exceed the 4 MiB resource budget. Disable a plugin before retrying.',
      );
    for (const [name, content] of text) {
      const target = path.join(directory, name);
      const expected = decoder.decode(content);
      const existing = await fs.readTextFile(target, io);
      if (existing.ok && existing.value === expected) continue;
      if (!existing.ok && existing.error.code !== 'not_found') throw existing.error;
      getOrThrow(await fs.createDir(path.dirname(target), { recursive: true }, io));
      getOrThrow(await fs.writeFile(target, expected, io));
    }
    if (!saved.ok) {
      let encoded = '';
      for (let at = 0; at < bytes.length; at += 16384)
        encoded += String.fromCharCode(...bytes.subarray(at, at + 16384));
      getOrThrow(await fs.writeFile(cache, btoa(encoded), io));
    }
    result.push({ ...entry, directory });
  }
  return result;
}
