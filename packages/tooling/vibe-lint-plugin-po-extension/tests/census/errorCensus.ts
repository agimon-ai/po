import * as fs from 'node:fs';
import * as path from 'node:path';

import ts from 'typescript';

import { resolveHeritageExpression } from '../../src/rules/effectErrorClass.js';

const PACKAGE_STAGING_PREFIX = '.po-package-';
const EFFECT_BASE_PREVIEW_LENGTH = 60;
const DEFAULT_ROOTS = ['packages', 'layers', 'internal/apps'] as const;
const SKIP_DIRS = new Set([
  'node_modules',
  'dist',
  '.turbo',
  'coverage',
  '.git',
  'tests',
  'test',
  '__tests__',
  'fixtures',
  '__fixtures__',
]);
const SOURCE_FILE_PATTERN = /\.(?:ts|tsx|mts|cts)$/u;
const SKIPPED_FILE_PATTERN = /(?:\.d\.(?:ts|mts|cts)|\.(?:test|spec|stories)\.[cm]?tsx?)$/u;

export type ErrorCensusKind = 'effect' | 'vanilla' | 'subclass';

export interface ErrorCensusRow {
  pkg: string;
  file: string;
  class: string;
  base: string;
  kind: ErrorCensusKind;
  outsideDataTypes: boolean;
}

export interface ErrorCensusTotals {
  effect: number;
  vanilla: number;
  subclass: number;
  outside: number;
}

export interface ErrorCensusReport {
  totals: ErrorCensusTotals;
  rows: ErrorCensusRow[];
}

interface DiscoveredPackage {
  name: string;
  srcDir: string;
}

function readPackageName(packageDir: string, repoRoot: string): string {
  try {
    const parsed = JSON.parse(fs.readFileSync(path.join(packageDir, 'package.json'), 'utf8')) as { name?: unknown };
    if (typeof parsed.name === 'string' && parsed.name.length > 0) return parsed.name;
  } catch {
    // Fall back to relative path when manifest cannot be read.
  }
  return path.relative(repoRoot, packageDir).split(path.sep).join('/');
}

function discoverPackages(dir: string, repoRoot: string, out: DiscoveredPackage[]): void {
  if (!fs.existsSync(dir)) return;
  const manifest = path.join(dir, 'package.json');
  const srcDir = path.join(dir, 'src');
  if (fs.existsSync(manifest) && fs.existsSync(srcDir) && fs.statSync(srcDir).isDirectory()) {
    out.push({ name: readPackageName(dir, repoRoot), srcDir });
  }
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue;
    if (entry.name === 'src' || SKIP_DIRS.has(entry.name) || entry.name.startsWith(PACKAGE_STAGING_PREFIX)) continue;
    discoverPackages(path.join(dir, entry.name), repoRoot, out);
  }
}

export function collectPackageSourceFiles(
  repoRoot: string,
  roots: readonly string[] = DEFAULT_ROOTS,
): { pkg: string; file: string }[] {
  const packages: DiscoveredPackage[] = [];
  for (const root of roots) {
    discoverPackages(path.join(repoRoot, root), repoRoot, packages);
  }
  packages.sort((a, b) => a.srcDir.localeCompare(b.srcDir));

  const files: { pkg: string; file: string }[] = [];
  const walk = (dir: string, pkgName: string): void => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name) || entry.name.startsWith(PACKAGE_STAGING_PREFIX)) continue;
      const fullPath = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(fullPath, pkgName);
      } else if (SOURCE_FILE_PATTERN.test(entry.name) && !SKIPPED_FILE_PATTERN.test(entry.name)) {
        files.push({ pkg: pkgName, file: fullPath });
      }
    }
  };

  for (const pkg of packages) {
    walk(pkg.srcDir, pkg.name);
  }
  files.sort((a, b) => a.file.localeCompare(b.file));
  return files;
}

/** Finds the workspace package and export name for a base class imported through a bare specifier. */
function findPackageImport(
  sourceFile: ts.SourceFile,
  localName: string,
): { packageName: string; importedName: string } | undefined {
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    if (specifier.startsWith('.') || specifier.startsWith('node:')) continue;
    const named = statement.importClause?.namedBindings;
    if (!named || !ts.isNamedImports(named)) continue;
    for (const element of named.elements) {
      if (element.name.text !== localName) continue;
      const segments = specifier.split('/');
      const packageName = specifier.startsWith('@') ? segments.slice(0, 2).join('/') : (segments[0] ?? specifier);
      return { packageName, importedName: (element.propertyName ?? element.name).text };
    }
  }
  return undefined;
}

export function runErrorCensus(repoRoot: string, roots: readonly string[] = DEFAULT_ROOTS): ErrorCensusReport {
  const entries = collectPackageSourceFiles(repoRoot, roots);
  const cache = new Map<string, ts.SourceFile | null>();
  const rows: ErrorCensusRow[] = [];
  const pendingPackageBases: { row: ErrorCensusRow; packageName: string; importedName: string }[] = [];

  for (const entry of entries) {
    const text = fs.readFileSync(entry.file, 'utf8');
    if (!/\bclass\b/u.test(text)) continue;
    const sourceFile = ts.createSourceFile(entry.file, text, ts.ScriptTarget.Latest, true);
    cache.set(path.resolve(entry.file), sourceFile);

    const normalizedFile = entry.file.split(path.sep).join('/');
    const outsideDataTypes = !normalizedFile.includes('/src/dataTypes/');
    const relativeFile = path.relative(repoRoot, entry.file).split(path.sep).join('/');

    const visit = (node: ts.Node): void => {
      if ((ts.isClassDeclaration(node) || ts.isClassExpression(node)) && node.heritageClauses) {
        for (const clause of node.heritageClauses) {
          if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
          for (const type of clause.types) {
            const resolution = resolveHeritageExpression(type.expression, sourceFile, entry.file, cache);
            const rawBase = type.expression.getText(sourceFile);
            let kind: ErrorCensusKind | undefined;
            if (resolution.kind === 'effect') {
              kind = 'effect';
            } else if (resolution.kind === 'builtin') {
              kind = resolution.direct ? 'vanilla' : 'subclass';
            } else if (ts.isIdentifier(type.expression) && type.expression.text.endsWith('Error')) {
              kind = 'subclass';
            }
            if (!kind) continue;
            const row: ErrorCensusRow = {
              pkg: entry.pkg,
              file: relativeFile,
              class: node.name?.text ?? '(anonymous)',
              base: kind === 'effect' ? rawBase.slice(0, EFFECT_BASE_PREVIEW_LENGTH) : rawBase,
              kind,
              outsideDataTypes,
            };
            rows.push(row);
            if (resolution.kind === 'unknown' && ts.isIdentifier(type.expression)) {
              const packageImport = findPackageImport(sourceFile, type.expression.text);
              if (packageImport) pendingPackageBases.push({ row, ...packageImport });
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };

    visit(sourceFile);
  }

  // A base imported from another workspace package counts as Effect when that package's own row for it does.
  for (const pending of pendingPackageBases) {
    const parent = rows.find(
      (candidate) => candidate.pkg === pending.packageName && candidate.class === pending.importedName,
    );
    if (parent?.kind === 'effect') pending.row.kind = 'effect';
  }

  const totals: ErrorCensusTotals = {
    effect: 0,
    vanilla: 0,
    subclass: 0,
    outside: 0,
  };
  for (const row of rows) {
    totals[row.kind] += 1;
    if (row.outsideDataTypes) totals.outside += 1;
  }

  return { totals, rows };
}
