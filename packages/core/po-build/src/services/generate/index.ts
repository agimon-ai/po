// sync: Public generateExtension contract is synchronous, deferred with its cross-package callers to phase 2.
import fs from 'node:fs';
import path from 'node:path';

import {
  API_ROUTES_MODULE,
  BUILD_TARGET_PLATFORMS,
  GENERATED_CLIENT_NAME,
  GENERATED_DIR,
  GENERATED_ENTRY_FILENAMES,
  GENERATED_ENTRY_NAMES,
  GENERATED_NATIVE_CLIENT_NAME,
  MIGRATIONS_ENTRY,
  MODEL_DIALECTS,
} from '../../constants/layout';
import type { ExtensionGraph, ExtensionNotice } from '../../types/extensionGraph';
import { type GeneratedModels, generateModels } from '../modelCodegen';
import { dialectEntry } from '../modelCodegen/routes';
import { renderApiClient, renderNativeApiClient } from '../renderClient';
import {
  renderMcpEntry,
  renderDevelopmentDatabaseEntry,
  renderMigrationsEntry,
  renderModelsEntry,
  renderNativeEntry,
  renderServerEntry,
  renderWebEntry,
} from '../renderEntry';
import { renderMcpWidgets } from '../renderMcpWidgets';
import { resolveTarget } from '../resolveTarget';
import type { BuildTarget } from '../resolveTarget/type';
import { RETIRED_PLATFORM_NOTICE, scanExtensions } from '../scan';
import { writeGenerated } from '../writeGenerated';
import type { GenerateOptions, GenerateResult } from './type';

/** `@agimon-ai/po-plan` becomes `plan`. */
export function defaultPluginId(packageName: string): string {
  return packageName.replace(/^@[^/]+\//u, '').replace(/^po-/u, '');
}

interface PackageManifest {
  name?: unknown;
}

function readManifest(packageDir: string): PackageManifest {
  return JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as PackageManifest;
}

function readPackageName(packageDir: string): string {
  const manifest = readManifest(packageDir);
  if (typeof manifest.name !== 'string') throw new Error(`${packageDir}/package.json has no name`);
  return manifest.name;
}

const RENDERERS: Readonly<Record<BuildTarget, typeof renderServerEntry>> = {
  server: renderServerEntry,
  web: renderWebEntry,
  native: renderNativeEntry,
  mcp: renderMcpEntry,
};

const ENTRY_FILENAME: Readonly<Record<BuildTarget, string>> = GENERATED_ENTRY_FILENAMES;

/**
 * Scans a package and renders every entry its tree calls for.
 *
 * A target with nothing in it produces no file, so a backend-only package
 * never grows an empty cockpit entry. A misplaced routed file fails the
 * build unless `strictLayout: false`, which gathers scan notices instead.
 * Resolution notices are always gathered rather than thrown.
 */
export function generateExtension(options: GenerateOptions): GenerateResult {
  const packageName = options.packageName ?? readPackageName(options.packageDir);
  const pluginId = options.pluginId ?? defaultPluginId(packageName);

  const graph: ExtensionGraph = scanExtensions(options);
  const notices: ExtensionNotice[] = [...graph.notices];
  const files = new Map<string, string>();
  const targets: BuildTarget[] = [];
  let database: GeneratedModels | undefined;
  const mcpWidgets = options.target === 'mcp' ? renderMcpWidgets(graph, packageName, GENERATED_DIR) : undefined;
  if (mcpWidgets?.source !== undefined) files.set(`${GENERATED_DIR}/mcp-ui.ts`, mcpWidgets.source);

  // Here rather than in the scan, deliberately. The poRoutedFilePosition lint
  // rule calls scanExtensions() directly, so a scan notice would make `.ios` a
  // hard preflight failure and cost us the forward-looking platforms we kept on
  // purpose. resolveTarget runs once per target, which would repeat it per target.
  for (const entry of graph.entries) {
    if (entry.platform === undefined || BUILD_TARGET_PLATFORMS.includes(entry.platform)) continue;
    notices.push({
      path: entry.file,
      message: `'${entry.platform}' is a forward-looking platform with no build target; this file is not emitted for server, web, native or mcp`,
    });
  }

  const retired = graph.notices.filter((notice) => notice.message === RETIRED_PLATFORM_NOTICE);
  if (retired.length > 0) {
    throw new Error(
      `${packageName}: ${RETIRED_PLATFORM_NOTICE}\n${retired.map((notice) => `  ${notice.path}`).join('\n')}`,
    );
  }

  if (options.strictLayout !== false && graph.notices.length > 0) {
    throw new Error(
      `${packageName}: misplaced routed files (set strictLayout: false to report them as notices)\n${graph.notices
        .map((notice) => `  ${notice.path}: ${notice.message}`)
        .join('\n')}`,
    );
  }

  const requestedTargets = options.target === undefined ? (['server', 'web', 'native'] as const) : [options.target];
  for (const target of requestedTargets) {
    const resolution = resolveTarget(graph, target);
    notices.push(...resolution.notices);
    if (resolution.models.length) {
      database = generateModels(options.packageDir, resolution.models, options.check);
      const { contribution, dialects, models } = database;
      for (const dialect of dialects) {
        const migrations = { [dialect]: contribution.migrations[dialect] };
        files.set(dialectEntry('migrations', dialect), renderMigrationsEntry([{ ...contribution, migrations }]));
        files.set(
          dialectEntry('models', dialect),
          renderModelsEntry(models.map(({ name, files }) => ({ name, file: files[dialect]! }))),
        );
      }
      files.set(MIGRATIONS_ENTRY, renderDevelopmentDatabaseEntry(dialects));
    }
    if (
      !resolution.models.length &&
      resolution.contributions.length === 0 &&
      resolution.escapeHatches.length === 0 &&
      resolution.roots.length === 0
    )
      continue;

    targets.push(target);
    const render = RENDERERS[target];
    const source = render(resolution, {
      packageName,
      pluginId,
      root: graph.root,
      entryDir: GENERATED_DIR,
      ...(target === 'server' &&
        resolution.roots.some((root) => root.scope === 'workspace') && {
          edgeFiles: fs.globSync('{src/**/*.edge.ts,*.edge.ts}', { cwd: options.packageDir }).sort(),
        }),
      mcpWidgets: mcpWidgets?.declarations,
    });
    files.set(`${GENERATED_DIR}/${ENTRY_FILENAME[target]}.ts`, source);
  }

  // Not another build target: no host loads it as an entry, and adding one to
  // the target loop would mean a resolution pass and a contribution field for
  // something that is only ever imported by a routed frontend file.
  //
  // Only for a package that has a browser half. The client exists to be called
  // from a page and it carries the sealed transport, so emitting one into a
  // node-only package asks that package to depend on a browser runtime it never
  // loads, to satisfy a file nothing imports.
  const hasRouteTable = options.target === undefined && fs.existsSync(path.join(options.packageDir, API_ROUTES_MODULE));
  const hasBrowserHalf = targets.includes('web');
  const client =
    hasRouteTable && hasBrowserHalf
      ? renderApiClient(graph, { packageName, pluginId, root: graph.root, entryDir: GENERATED_DIR })
      : undefined;
  if (client !== undefined) files.set(`${GENERATED_DIR}/${GENERATED_CLIENT_NAME}.ts`, client);

  // The native half gets its own file rather than a shared one, because the
  // browser client's two imports are exactly what the native host refuses.
  const hasNativeHalf = targets.includes('native');
  const nativeClient =
    hasRouteTable && hasNativeHalf
      ? renderNativeApiClient(graph, { packageName, pluginId, root: graph.root, entryDir: GENERATED_DIR })
      : undefined;
  if (nativeClient !== undefined) files.set(`${GENERATED_DIR}/${GENERATED_NATIVE_CLIENT_NAME}.ts`, nativeClient);
  if (hasRouteTable && (hasBrowserHalf || hasNativeHalf) && client === undefined && nativeClient === undefined) {
    notices.push({
      path: API_ROUTES_MODULE,
      message: 'declares API routes, but no (backend)/api/<base-path>/ folder says where they are mounted',
    });
  }

  const managed =
    options.target === undefined
      ? GENERATED_ENTRY_NAMES.filter(
          (name) => name !== 'mcp' || !fs.existsSync(path.join(options.packageDir, 'tsdown.mcp.config.ts')),
        ).map((name) => `${GENERATED_DIR}/${name}.ts`)
      : [
          `${GENERATED_DIR}/${ENTRY_FILENAME[options.target]}.ts`,
          ...(options.target === 'server'
            ? [
                MIGRATIONS_ENTRY,
                ...MODEL_DIALECTS.flatMap((dialect) => [
                  dialectEntry('migrations', dialect),
                  dialectEntry('models', dialect),
                ]),
              ]
            : []),
          ...(options.target === 'mcp' ? [`${GENERATED_DIR}/mcp-ui.ts`] : []),
        ];
  const { changed } = writeGenerated(options.packageDir, files, options.check, managed);
  return { graph, packageName, pluginId, files, changed, notices, targets, ...(database && { database }) };
}
