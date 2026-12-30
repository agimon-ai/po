// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { generatedEntrySource } from './manifestEntries.js';
import { normalizeEntry, pluginBlocks, readManifest } from './webPlugin.js';

const PACKAGE_MANIFEST_NAME = 'package.json';
/**
 * Where a server plugin entry may live.
 *
 * Two spellings while the folder convention lands: a package that has not
 * adopted it hand-writes src/extensions/server.ts, and a migrated one has the
 * build write generated/server.ts, because src holds authored code only.
 */
const SERVER_ENTRIES: readonly string[] = ['./src/extensions/server.ts', './generated/server.ts'];

/** Narrows as well as tests, so the checks below keep a defined entry path. */
function isServerEntry(entry: string | undefined): entry is string {
  return entry !== undefined && SERVER_ENTRIES.includes(entry);
}
const SERVER_DIST = './dist/extensions/server.mjs';
const SERVER_SCOPES = new Set(['host', 'workspace', 'session']);
const LEGACY_EXPORT_KEYS = new Set([
  './extensions/headless',
  './package-api-loader',
  './server-facet-loader',
  './session-api',
  './sessionApi',
  './hub-api',
  './api/git',
]);
const LEGACY_EXPORT_TARGET_PATTERN = /(?:packageApiLoader|serverFacetLoader|legacyApiFiles|\.routes\.|\.facets\.)/iu;

interface LegacyApiManifest {
  poApi?: unknown;
}

interface ServerCompositionManifest {
  name?: string;
  poServer?: unknown;
  poWeb?: unknown;
  pi?: { extensions?: unknown };
  exports?: unknown;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function hasFile(configRoot: string, relativePath: string): boolean {
  return fs.existsSync(path.join(configRoot, relativePath));
}

function hasServerImplementation(configRoot: string): boolean {
  return [
    'src/adapters/server',
    'src/adapters/headless',
    'src/exports/extensions/server.ts',
    'src/extensions/server.ts',
    'src/extensions/headless.ts',
    'generated/server.ts',
  ].some((relativePath) => hasFile(configRoot, relativePath));
}

function isPureExportFacade(configRoot: string, entry: string): boolean {
  const sourcePath = path.join(configRoot, entry.replace(/^\.\//u, ''));
  if (!fs.existsSync(sourcePath)) return true;
  const source = ts.createSourceFile(sourcePath, fs.readFileSync(sourcePath, 'utf8'), ts.ScriptTarget.Latest, true);
  return source.statements.length > 0 && source.statements.every((statement) => ts.isExportDeclaration(statement));
}

function canonicalSurfaceViolations(manifest: ServerCompositionManifest, configRoot: string): string[] {
  const violations: string[] = [];
  const exportsMap = isRecord(manifest.exports) ? manifest.exports : {};
  if (manifest.name === '@agimon-ai/po' || manifest.name?.startsWith('@agimon-ai/po-')) {
    for (const retired of ['./pi', './extensions/pi', './piExtension', './runtimePiExtension']) {
      if (retired in exportsMap)
        violations.push(`Po-owned Pi export ${retired} is retired. Use native extension surfaces.`);
    }
  }
  for (const [key, target] of Object.entries(exportsMap)) {
    if (LEGACY_EXPORT_KEYS.has(key) || LEGACY_EXPORT_TARGET_PATTERN.test(JSON.stringify(target))) {
      violations.push(`Remove legacy package export ${key}; only canonical extension surfaces may be host-loaded.`);
    }
  }
  for (const block of pluginBlocks(manifest)) {
    if (block.hub !== undefined) violations.push('Remove poWeb.hub; server plugins own hub runtime behavior.');
  }

  const entries = new Set<string>();
  const server = isRecord(manifest.poServer) ? manifest.poServer.entry : undefined;
  if (typeof server === 'string') entries.add(server);
  for (const block of pluginBlocks(manifest)) {
    const client = normalizeEntry(block.client);
    if (client) entries.add(client);
  }
  for (const entry of entries) {
    if (entry.startsWith('./src/exports/') && !isPureExportFacade(configRoot, entry)) {
      violations.push(
        `Canonical surface entry ${entry} must contain forwarding exports only; move executable composition into src/extensions.`,
      );
    }
  }
  return violations;
}

function hasDefaultServerExport(configRoot: string, entry: string): boolean {
  const filename = path.join(configRoot, entry);
  const source = ts.createSourceFile(filename, fs.readFileSync(filename, 'utf8'), ts.ScriptTarget.Latest, true);
  return source.statements.some(
    (statement) =>
      (ts.isExportAssignment(statement) && !statement.isExportEquals) ||
      (ts.isExportDeclaration(statement) &&
        statement.exportClause &&
        ts.isNamedExports(statement.exportClause) &&
        statement.exportClause.elements.some((element) => element.name.text === 'default')) ||
      (ts.canHaveModifiers(statement) &&
        ts.getModifiers(statement)?.some((modifier) => modifier.kind === ts.SyntaxKind.DefaultKeyword)),
  );
}

function serverCompositionViolations(manifest: ServerCompositionManifest, configRoot: string): string[] {
  const violations: string[] = [];
  const block = manifest.poServer;
  if (block === undefined) {
    if (hasServerImplementation(configRoot)) {
      violations.push(
        'server composition implementation requires package.json poServer and a canonical src/extensions/server.ts entry',
      );
    }
    return violations;
  }
  if (!isRecord(block)) return ['poServer must be an object with entry, dist, and scopes'];

  const entry = typeof block.entry === 'string' ? block.entry : undefined;
  if (!isServerEntry(entry)) {
    violations.push(`poServer.entry must be one of ${SERVER_ENTRIES.join(' or ')}`);
  } else if (!hasFile(configRoot, entry.slice(2)) && !generatedEntrySource(configRoot, entry.slice(2))) {
    violations.push(`poServer.entry has no source file: ${entry}`);
  } else if (hasFile(configRoot, entry.slice(2)) && !hasDefaultServerExport(configRoot, entry)) {
    violations.push('poServer.entry must export its defineEffectServerPlugin value as default for the server loader');
  }

  const dist = block.dist;
  if (dist !== SERVER_DIST) {
    violations.push(`poServer.dist must be ${SERVER_DIST}`);
  }

  if (!Array.isArray(block.scopes) || block.scopes.length === 0) {
    violations.push('poServer.scopes must be a non-empty array of host, workspace, and/or session');
  } else {
    const scopes = block.scopes;
    const invalid = scopes.filter((scope) => typeof scope !== 'string' || !SERVER_SCOPES.has(scope));
    if (invalid.length > 0)
      violations.push(
        `poServer.scopes contains invalid values: ${invalid.join(', ')}${invalid.includes('global') ? " (scope 'global' was renamed to 'host'; run po sync)" : ''}`,
      );
    if (new Set(scopes).size !== scopes.length) violations.push('poServer.scopes must not contain duplicates');
  }

  if (!isServerEntry(entry)) return violations;
  const exportKey = './extensions/server';
  const exportsMap = isRecord(manifest.exports) ? manifest.exports : undefined;
  const exported = exportsMap?.[exportKey];
  if (!isRecord(exported)) {
    violations.push(`package.json exports must publish ${exportKey} for poServer.entry`);
    return violations;
  }
  const expected = {
    types: './dist/extensions/server.d.mts',
    import: './dist/extensions/server.mjs',
    require: './dist/extensions/server.cjs',
  };
  for (const [condition, target] of Object.entries(expected)) {
    if (exported[condition] !== target) {
      violations.push(`package.json exports ${exportKey}.${condition} must be ${target}`);
    }
  }

  return violations;
}

/**
 * HTTP APIs are mounted through the package's server plugin. Keep the old manifest field
 * rejected so repository-owned packages cannot author a second, unmanaged path.
 */
export const packageApiManifest: RuleDefinition = {
  preflight: true,
  rule: 'Packages expose only canonical browser-client and server extension surfaces',
  rationale:
    'Canonical host ownership uses poWeb.client, and one server plugin. Legacy manifests, web-owned hub runtimes, loader exports, headless aliases, and executable entry wrappers preserve competing lifecycle paths.',
  check(filePath, configRoot) {
    if (path.basename(filePath) !== PACKAGE_MANIFEST_NAME) return null;
    const manifest = readManifest(configRoot) as (LegacyApiManifest & ServerCompositionManifest) | null;
    if (!manifest) return null;
    const violations = [
      ...(manifest.pi !== undefined &&
      (manifest.name === '@agimon-ai/po' || manifest.name?.startsWith('@agimon-ai/po-'))
        ? ['Po-owned Pi entries are retired. Remove package.json pi metadata.']
        : []),
      ...(manifest.poApi === undefined
        ? []
        : [
            'Remove the legacy poApi manifest declaration and register the API through the PoServerPlugin under poServer.',
          ]),
      ...serverCompositionViolations(manifest, configRoot),
      ...canonicalSurfaceViolations(manifest, configRoot),
    ];
    return violations.length > 0 ? violations.join(' ') : null;
  },
};
