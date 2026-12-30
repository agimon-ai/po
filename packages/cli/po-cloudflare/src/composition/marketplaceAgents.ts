import {
  loadDomainsAsync,
  marketplaceSnapshotEntries,
  marketplaceInstalledPath,
  marketplaceSnapshotPath,
  pluginDirectoryForSource,
  readHostMarketplaceOrigin,
} from '@agimon-ai/po-config/domains';
import {
  BACKGROUND_CONTEXT,
  getOrThrow,
  readTextIfExists,
  writeFileAtomic,
  type FileSystem,
} from '@agimon-ai/po-core/platform';
import { readBoundedBody } from '@agimon-ai/po-core/verifiedArchive';
import { materializePluginEntries } from '@agimon-ai/po-domain/plugins';
import type { Path } from 'effect';

import type { WorkspaceRows, FileRoute } from './computerFileStore';
import type { FileRow } from './doFileSystem';
import { durableObjectPath } from './durableObjectPath';

const io = BACKGROUND_CONTEXT;
const MAX_SNAPSHOT = 8 * 1024 * 1024;
const encoder = new TextEncoder();

export interface HostedAgentResource {
  name: string;
  version: string;
  sha256: string;
  files: Record<string, string>;
}

export interface CloudAgentSnapshot {
  files: Record<string, string>;
  roots: string[];
  agents: { directory: string; domains: string[]; standalone: boolean }[];
}

/** The owner writes only an origin-bound, validated discovery document. Installed resources remain independently pinned. */
export async function refreshCloudAgentCatalog(
  fs: FileSystem,
  home: string,
  path: Path.Path,
  request: typeof fetch,
): Promise<void> {
  const origin = await readHostMarketplaceOrigin(fs, home, {}, io, path);
  const file = marketplaceSnapshotPath(home, {}, origin, path);
  // A completed refresh must not leave a timer pending when the owner is evicted.
  const controller = new AbortController();
  const timeout = setTimeout(() => controller.abort(), 5000);
  try {
    const response = await request(`${origin}/marketplace/v1/catalog.json`, {
      redirect: 'error',
      signal: controller.signal,
    });
    if (!response.ok || response.redirected) throw new Error('Marketplace unavailable');
    const body = await readBoundedBody(response.body, 2 * 1024 * 1024);
    const text = JSON.stringify({
      origin,
      document: JSON.parse(new TextDecoder('utf-8', { fatal: true, ignoreBOM: false }).decode(body)),
    });
    marketplaceSnapshotEntries(text, origin, path);
    getOrThrow(await fs.createDir(path.dirname(file), { recursive: true }, io));
    await writeFileAtomic(fs, file, text, io, path);
  } catch (error) {
    const previous = await readTextIfExists(fs, file, io);
    if (previous !== undefined) marketplaceSnapshotEntries(previous, origin, path);
    // An offline first boot has built-ins only. No selection is inferred from catalog availability.
    else if (!(error instanceof Error)) throw error;
  } finally {
    clearTimeout(timeout);
  }
}

/** Binding-only owner snapshot. Callers cannot supply an org, filesystem path, package or URL. */
export async function cloudAgentSnapshot(
  fs: FileSystem,
  home: string,
  path: Path.Path,
  resources: readonly HostedAgentResource[] = [],
): Promise<CloudAgentSnapshot> {
  const origin = await readHostMarketplaceOrigin(fs, home, {}, io, path);
  const manifest = await loadDomainsAsync(fs, home, io, home, {}, origin, path);
  const snapshot: CloudAgentSnapshot = { files: {}, roots: [], agents: [] };
  let size = 0;
  const put = (file: string, text: string) => {
    size += encoder.encode(file).byteLength + encoder.encode(text).byteLength;
    if (size > MAX_SNAPSHOT)
      throw new Error(
        'Enabled cloud agent plugins exceed the 8 MiB session snapshot limit. Disable a plugin before retrying.',
      );
    snapshot.files[file] = text;
  };
  // Only the marketplace authority is projected here. Provider secrets and unrelated host config never cross this snapshot.
  const config = path.join(home, '.po', 'config.yaml');
  put(config, JSON.stringify({ marketplace: { url: origin } }));
  snapshot.roots.push(config);
  for (const file of [
    path.join(home, '.po', 'domains.yaml'),
    marketplaceSnapshotPath(home, {}, origin, path),
    marketplaceInstalledPath(home, {}, origin, undefined, path),
  ]) {
    const text = await readTextIfExists(fs, file, io);
    if (text !== undefined) {
      put(file, text);
      snapshot.roots.push(file);
    }
  }
  const disabled = new Set(manifest.disabled ?? []);
  const standalone = new Set(manifest.standalone ?? []);
  for (const [name, entry] of Object.entries(manifest.plugins.entries)) {
    if (disabled.has(name) || entry.source.type !== 'npm' || !entry.source.integrity) continue;
    const domains = Object.entries(manifest.domains)
      .filter(([, domain]) =>
        domain.plugins?.some((value) => (typeof value === 'string' ? value : value.name) === name),
      )
      .map(([domain]) => domain);
    if (!standalone.has(name) && domains.length === 0) continue;
    if (entry.source.registry !== `${origin}/registry`)
      throw new Error('Cloud agent source is not admitted by this host.');
    const directory = pluginDirectoryForSource(entry.source, path.join(home, '.po'), path);
    await materializePluginEntries([{ name, source: entry.source, directory }], {
      fs,
      path,
      readOrigin: () => readHostMarketplaceOrigin(fs, home, {}, io, path),
      homeDirectory: home,
      environment: {},
    });
    snapshot.roots.push(directory);
    const walk = async (folder: string, depth: number): Promise<void> => {
      if (depth > 12) throw new Error('Cloud agent resource nesting exceeds limit.');
      for (const item of getOrThrow(await fs.listDir(folder, io))) {
        const file = path.join(folder, item.name);
        if (item.kind === 'directory') await walk(file, depth + 1);
        else if (item.kind === 'file') {
          const relative = path.relative(directory, file);
          if (
            relative === '.po-cloud-archive' ||
            relative === 'package.json' ||
            /^\.(?:claude|codex|cursor)-plugin\/plugin\.json$/u.test(relative) ||
            /^(?:skills|agents)\/.+\.md$/u.test(relative)
          )
            put(file, getOrThrow(await fs.readTextFile(file, io)));
        }
      }
    };
    await walk(directory, 0);
    if (getOrThrow(await fs.exists(path.join(directory, 'agents'), io)))
      snapshot.agents.push({ directory: path.join(directory, 'agents'), domains, standalone: standalone.has(name) });
  }
  if (resources.length) {
    // Flatten the already resolved host selection, then add binding-admitted resources. Generated paths are
    // projection addresses only: they are never read back as installation authority.
    const entries: Record<string, unknown> = {};
    for (const [name, entry] of Object.entries(manifest.plugins.entries)) {
      const { type, ...source } = entry.source;
      entries[name] = { source: { source: type === 'git' ? 'url' : type, ...source } };
    }
    const selected = [...standalone];
    for (const resource of resources) {
      const directory = path.join(home, '.po', 'org-agent-resources', resource.sha256);
      const id = `org-agent-${resource.sha256}`;
      entries[id] = { source: { source: 'local', path: directory } };
      selected.push(id);
      snapshot.roots.push(directory);
      for (const [relative, text] of Object.entries(resource.files)) put(path.join(directory, relative), text);
      put(
        path.join(directory, '.claude-plugin/plugin.json'),
        JSON.stringify({ name: resource.name, version: resource.version }),
      );
      if (Object.keys(resource.files).some((relative) => relative.startsWith('agents/')))
        snapshot.agents.push({ directory: path.join(directory, 'agents'), domains: [], standalone: true });
    }
    const domains = Object.fromEntries(
      Object.entries(manifest.domains).map(([name, { baseDirectory: _base, ...domain }]) => [name, domain]),
    );
    const file = path.join(home, '.po', 'domains.yaml');
    const previous = snapshot.files[file];
    if (previous !== undefined) size -= encoder.encode(file).byteLength + encoder.encode(previous).byteLength;
    put(
      file,
      JSON.stringify({
        plugins: { entries, standalone: selected, disabled: [...disabled] },
        domains,
        aliases: manifest.aliases,
        ...(manifest.defaultDomains ? { defaultDomains: manifest.defaultDomains } : {}),
      }),
    );
    if (!snapshot.roots.includes(file)) snapshot.roots.push(file);
  }
  return snapshot;
}

/** Immutable owner-provided text. Sessions cannot rewrite plugin selection, archives or approved resources. */
export function cloudAgentRoutes(snapshot: CloudAgentSnapshot): FileRoute[] {
  const path = durableObjectPath;
  let size = 0;
  const rows = new Map<string, FileRow>();
  for (const [file, text] of Object.entries(snapshot.files)) {
    size += encoder.encode(file).byteLength + encoder.encode(text).byteLength;
    if (size > MAX_SNAPSHOT) throw new Error('Cloud agent snapshot exceeds limit.');
    const content = encoder.encode(text);
    rows.set(file, { path: file, kind: 'file', content, size: content.byteLength, mtimeMs: 0 });
    for (let at = path.dirname(file); at !== '/'; at = path.dirname(at)) {
      if (!rows.has(at)) rows.set(at, { path: at, kind: 'directory', size: 0, mtimeMs: 0 });
    }
  }
  const denied = async () => {
    throw new Error('Installed cloud agent resources are read-only. Change plugin selection in Settings.');
  };
  const store: WorkspaceRows = {
    maxFileBytes: () => 1024 * 1024,
    get: async (target) => rows.get(target),
    children: async (target) => [...rows.values()].filter((row) => path.dirname(row.path) === target),
    load: async (row) => row.content ?? new Uint8Array(),
    put: denied,
    delete: denied,
    move: denied,
  };
  return snapshot.roots.map((root) => ({ root, rows: store }));
}
