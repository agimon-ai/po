// sync: Public syncManifest/writeManifest and synchronous poExtension callers are deferred to phase 2.
import fs from 'node:fs';
import path from 'node:path';

import { MODEL_SURFACE } from '../../constants/contributions';
import { GENERATED_DIR, NATIVE_PLATFORM, SERVER_DIST } from '../../constants/layout';
import type { ExtensionEntry, ExtensionGraph, ExtensionScope } from '../../types/extensionGraph';
import { toSnake } from '../identity';
import type { BuildTarget } from '../resolveTarget/type';
import type { ManifestSync } from './type';

const NATIVE_HOST_API_RANGE_PATTERN =
  /^>=(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?: <(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*))?$/u;

/** Preserves and validates an optional author-declared `poNative.hostApiRange` string. */
function preservedNativeHostApiRange(existing: unknown): string | undefined {
  if (typeof existing !== 'object' || existing === null || Array.isArray(existing)) return undefined;
  const raw = (existing as Record<string, unknown>).hostApiRange;
  if (raw === undefined) return undefined;
  if (typeof raw !== 'string') {
    throw new Error('poNative.hostApiRange must be a string.');
  }
  const match = NATIVE_HOST_API_RANGE_PATTERN.exec(raw);
  if (!match) {
    throw new Error(
      `Invalid poNative.hostApiRange '${raw}': expected '>=X.Y.Z' or '>=X.Y.Z <A.B.C' with non-negative integer versions.`,
    );
  }
  const min = [Number(match[1]), Number(match[2]), Number(match[3])] as const;
  if (min.some((part) => !Number.isSafeInteger(part))) {
    throw new Error(`Invalid poNative.hostApiRange '${raw}': lower bound is out of range.`);
  }
  if (match[4] !== undefined) {
    const max = [Number(match[4]), Number(match[5]), Number(match[6])] as const;
    if (max.some((part) => !Number.isSafeInteger(part))) {
      throw new Error(`Invalid poNative.hostApiRange '${raw}': upper bound is out of range.`);
    }
    const cmp = min[0] !== max[0] ? min[0] - max[0] : min[1] !== max[1] ? min[1] - max[1] : min[2] - max[2];
    if (cmp >= 0) {
      throw new Error(`Invalid poNative.hostApiRange '${raw}': lower bound must be less than upper bound.`);
    }
  }
  return raw;
}

const SCOPE_ORDER: readonly ExtensionScope[] = ['host', 'workspace', 'session'];

const API_CONTRACTS_ENTRY = 'apiContracts';
const API_CONTRACTS_SOURCE = `src/exports/${API_CONTRACTS_ENTRY}.ts`;

/** The retired terminal entry, removed from any manifest built before the terminal host was. */
const PI_EXPORT = './extensions/pi';
const WEB_EXPORT = './extensions/web';
const WEB_DIST = './dist/extensions/web.mjs';
const NATIVE_EXPORT = './extensions/native';
const NATIVE_DIST = './dist/extensions/native.mjs';
const MCP_DIST = './dist/extensions/mcp.mjs';
const MCP_ENTRY = `./${GENERATED_DIR}/mcp.ts`;

/**
 * Which scopes a server plugin declares.
 *
 * The generated plugin cascades: a contribution declared at host registers at
 * host, workspace and session alike, because the server reads exactly one
 * scope declaration and nothing above it. So the declared set runs from the
 * shallowest contribution downward.
 */
function serverScopes(graph: ExtensionGraph): ExtensionScope[] {
  const declared = graph.entries.filter((entry) => entry.side === 'backend' && entry.surface !== MODEL_SURFACE);
  // Model-only packages contribute host migrations without mounting an API.
  if (declared.length === 0) return ['host'];
  const shallowest = Math.min(...declared.map((entry) => SCOPE_ORDER.indexOf(entry.scope)));
  return SCOPE_ORDER.slice(shallowest);
}

/**
 * The frontend files one frontend host reads.
 *
 * Native reads only `.native` files, and the cockpit never reads them, so the
 * two hosts' blocks describe disjoint halves of the same `(frontend)` side.
 */
function frontendEntries(graph: ExtensionGraph, host: 'web' | 'native'): ExtensionEntry[] {
  return graph.entries.filter(
    (entry) => entry.side === 'frontend' && (entry.platform === NATIVE_PLATFORM) === (host === NATIVE_PLATFORM),
  );
}

/**
 * Which scopes a frontend plugin declares.
 *
 * The cockpit does not cascade the way the server does. It merges the scopes
 * it is given, so a plugin declares exactly the ones it contributes to. The
 * native app reuses the same registry, so the same holds there.
 */
function frontendScopes(entries: readonly ExtensionEntry[]): ExtensionScope[] {
  const declared = new Set(entries.map((entry) => entry.scope));
  return SCOPE_ORDER.filter((scope) => declared.has(scope));
}

/** The frame types a frontend half claims, which its host reads before loading it. */
function channels(entries: readonly ExtensionEntry[]): string[] {
  return [
    ...new Set(entries.filter((entry) => entry.surface === 'channel').map((entry) => toSnake(entry.name))),
  ].sort();
}

/**
 * Restores the `types` condition tsdown's exports generation omits.
 *
 * tsdown derives the map from the built chunks, which is what makes it follow
 * the folder tree. But its `genSubExport` only ever emits `import`, `require`
 * or `default`: a declaration chunk contributes nothing to a subpath, so only
 * the root gets a top-level `types`. TypeScript still resolves a sibling
 * `.d.mts` under node16 and bundler resolution, but publint and attw read the
 * condition, so it belongs in the map.
 */
function withTypeConditions(packageDir: string, exportsMap: Record<string, unknown>): Record<string, unknown> {
  const next: Record<string, unknown> = {};
  for (const [subpath, target] of Object.entries(exportsMap)) {
    if (subpath === './package.json' || target === null || typeof target !== 'object') {
      next[subpath] = target;
      continue;
    }
    const conditions = target as Record<string, string>;
    const esm = conditions.import ?? conditions.default;
    const types = esm?.endsWith('.mjs') === true ? `${esm.slice(0, -'.mjs'.length)}.d.mts` : undefined;
    // Ahead of import and require: a resolver takes the first condition it
    // matches, so a types-aware one must not fall through to the runtime file.
    next[subpath] =
      conditions.types === undefined && types !== undefined && fs.existsSync(path.join(packageDir, types))
        ? { types, ...conditions }
        : conditions;
  }
  return next;
}

/**
 * Everything the manifest can say about a package that its tree already says.
 *
 * The host blocks are pure restatements of the folder tree: which hosts
 * the package contributes to, at which scopes, and which frame types the
 * browser claims. Leaving them hand-written is what made a package declare the
 * same thing in six places, so the build writes them.
 *
 * Returns the manifest rather than writing it, so a caller can diff it and a
 * test can read it without a filesystem.
 */
export function syncManifest(input: ManifestSync): Record<string, unknown> {
  const { packageDir, graph, targets, pluginId } = input;
  const manifest = { ...input.manifest };

  if (manifest.exports !== undefined && typeof manifest.exports === 'object') {
    const exportsMap = withTypeConditions(packageDir, manifest.exports as Record<string, unknown>);
    // The browser bundle is a real entry point now that it is built rather
    // than shipped as source, so it is exported like the other two. Import
    // only: its own config emits ESM and no declarations, because nothing
    // imports it as a typed module.
    //
    // Added from the target rather than from the file existing, because this
    // runs on the node build's build:done and the browser build follows it.
    delete exportsMap[PI_EXPORT];
    if (targets.includes('web')) exportsMap[WEB_EXPORT] = { import: WEB_DIST };
    else delete exportsMap[WEB_EXPORT];
    if (targets.includes('native')) exportsMap[NATIVE_EXPORT] = { import: NATIVE_DIST };
    else delete exportsMap[NATIVE_EXPORT];
    manifest.exports = Object.fromEntries(
      Object.entries(exportsMap).sort(([left], [right]) =>
        left === './package.json' ? 1 : right === './package.json' ? -1 : left.localeCompare(right),
      ),
    );
  }

  // Only the old generated terminal entry is retired. Leave authored Pi resources intact.
  if (
    manifest.pi &&
    typeof manifest.pi === 'object' &&
    'extensions' in manifest.pi &&
    Array.isArray(manifest.pi.extensions)
  ) {
    const extensions = manifest.pi.extensions.filter((entry) => entry !== './dist/extensions/pi.mjs');
    if (extensions.length !== manifest.pi.extensions.length) {
      const pi: Record<string, unknown> = { ...manifest.pi, extensions };
      if (!extensions.length) delete pi.extensions;
      if (Object.keys(pi).length) manifest.pi = pi;
      else delete manifest.pi;
    }
  }

  if (targets.includes('server')) {
    const contracts = fs.existsSync(path.join(packageDir, API_CONTRACTS_SOURCE))
      ? {
          contracts: {
            entry: `./${API_CONTRACTS_SOURCE}`,
            dist: `./dist/${API_CONTRACTS_ENTRY}.mjs`,
          },
        }
      : {};
    // Read back from the built plugin, so the manifest says what the code the host imports does.
    const provides = input.serverContracts?.provides ?? {};
    const injects = input.serverContracts?.injects ?? {};
    // Federation allowlists are authored package metadata, not inferred from mounted APIs.
    const server = manifest.poServer;
    const federation =
      server && typeof server === 'object' && 'federation' in server && Object.hasOwn(server, 'federation')
        ? server.federation
        : undefined;
    manifest.poServer = {
      entry: `./${GENERATED_DIR}/server.ts`,
      dist: SERVER_DIST,
      scopes: serverScopes(graph),
      ...(federation === undefined ? {} : { federation }),
      ...contracts,
      ...(input.serverContracts?.migrations ? { migrations: input.serverContracts.migrations } : {}),
      ...(input.serverContracts?.brain ? { brain: input.serverContracts.brain } : {}),
      ...(Object.keys(provides).length > 0 ? { provides } : {}),
      ...(Object.keys(injects).length > 0 ? { injects } : {}),
    };
  } else delete manifest.poServer;

  if (targets.includes('web')) {
    const entries = frontendEntries(graph, 'web');
    manifest.poWeb = {
      pluginId,
      ...(input.webMetadata ? { brain: input.webMetadata } : {}),
      channels: channels(entries),
      // The built browser bundle, not the source. Its own tsdown config
      // targets a browser and leaves every bare specifier external, so the
      // cockpit resolves one React rather than bundling a copy per plugin.
      client: WEB_DIST,
      scopes: frontendScopes(entries),
    };
  } else delete manifest.poWeb;

  if (targets.includes('native')) {
    const entries = frontendEntries(graph, 'native');
    const hostApiRange = preservedNativeHostApiRange(manifest.poNative);
    manifest.poNative = {
      pluginId,
      ...(input.nativeMetadata ? { brain: input.nativeMetadata } : {}),
      ...(hostApiRange === undefined ? {} : { hostApiRange }),
      channels: channels(entries),
      // The bundled native half. Every bare specifier stays external, and the
      // CLI's composition build checks each one against the host module list.
      client: NATIVE_DIST,
      scopes: frontendScopes(entries),
    };
  } else delete manifest.poNative;

  return manifest;
}

/** Updates only the MCP-owned manifest block, leaving normal build metadata untouched. */
export function syncMcpManifest(
  manifest: Record<string, unknown>,
  enabled: boolean,
  widgets: readonly string[] = [],
): Record<string, unknown> {
  const next = { ...manifest };
  if (enabled)
    next.poMcp = {
      entry: MCP_ENTRY,
      dist: MCP_DIST,
      scopes: ['session'],
      ...(widgets.length === 0
        ? {}
        : { ui: { entry: `./${GENERATED_DIR}/mcp-ui.ts`, dist: './dist/extensions/mcp-ui.mjs', widgets } }),
    };
  else delete next.poMcp;
  return next;
}

/** Writes the synced manifest when it differs, so a second build is a no-op. */
export function writeManifest(input: ManifestSync & { readonly targets: readonly BuildTarget[] }): boolean {
  const manifestPath = path.join(input.packageDir, 'package.json');
  const next = `${JSON.stringify(syncManifest(input), null, 2)}\n`;
  if (fs.readFileSync(manifestPath, 'utf8') === next) return false;
  fs.writeFileSync(manifestPath, next);
  return true;
}

/** Writes only MCP metadata after an isolated build. */
export function writeMcpManifest(packageDir: string, enabled: boolean, widgets: readonly string[] = []): boolean {
  const manifestPath = path.join(packageDir, 'package.json');
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8')) as Record<string, unknown>;
  const next = `${JSON.stringify(syncMcpManifest(manifest, enabled, widgets), null, 2)}\n`;
  if (fs.readFileSync(manifestPath, 'utf8') === next) return false;
  fs.writeFileSync(manifestPath, next);
  return true;
}
