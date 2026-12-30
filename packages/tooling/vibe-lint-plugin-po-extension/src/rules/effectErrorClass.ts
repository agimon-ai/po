// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { builtinErrorBase, effectDataBindings, effectErrorRoot } from './architecture.js';

const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts']);
const RESOLVE_SUFFIXES = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '/index.ts',
  '/index.tsx',
  '/index.mts',
  '/index.cts',
] as const;
const SKIPPED_FILE_PATTERN =
  /(?:\.d\.(?:ts|mts|cts)|\.(?:test|spec|stories)\.[cm]?tsx?)$|\/(?:tests?|__tests__|fixtures|__fixtures__|node_modules|dist)\//u;
const MAX_RESOLUTION_HOPS = 6;

export type HeritageResolution =
  | { kind: 'effect'; root: string }
  | { kind: 'builtin'; root: string; direct: boolean }
  | { kind: 'unknown' };

export interface EffectErrorViolation {
  className: string;
  base: string;
  root: string;
  direct: boolean;
}

export function isScopedErrorSourceFile(filePath: string): boolean {
  const normalized = filePath.split(path.sep).join('/');
  if (!normalized.includes('/src/')) return false;
  if (SKIPPED_FILE_PATTERN.test(normalized)) return false;
  return SOURCE_EXTENSIONS.has(path.extname(filePath));
}

function readSourceCached(filePath: string, cache: Map<string, ts.SourceFile | null>): ts.SourceFile | null {
  const resolved = path.resolve(filePath);
  if (cache.has(resolved)) return cache.get(resolved) ?? null;
  if (!fs.existsSync(resolved) || !SOURCE_EXTENSIONS.has(path.extname(resolved))) {
    cache.set(resolved, null);
    return null;
  }
  const sourceFile = ts.createSourceFile(resolved, fs.readFileSync(resolved, 'utf8'), ts.ScriptTarget.Latest, true);
  cache.set(resolved, sourceFile);
  return sourceFile;
}

export function resolveRelativeTsModule(fromFile: string, specifier: string): string | undefined {
  if (!specifier.startsWith('.')) return undefined;
  const base = path.resolve(path.dirname(fromFile), specifier).replace(/\.(?:js|mjs|cjs|ts|mts|cts|tsx)$/u, '');
  for (const suffix of RESOLVE_SUFFIXES) {
    const candidate = `${base}${suffix}`;
    try {
      if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
    } catch {
      continue;
    }
  }
  return undefined;
}

function hasModifier(node: ts.Node, kind: ts.SyntaxKind): boolean {
  if (!ts.canHaveModifiers(node)) return false;
  return ts.getModifiers(node)?.some((modifier) => modifier.kind === kind) ?? false;
}

function findLocalClass(sourceFile: ts.SourceFile, className: string): ts.ClassLikeDeclaration | undefined {
  let found: ts.ClassLikeDeclaration | undefined;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isClassDeclaration(node) && node.name?.text === className) {
      found = node;
      return;
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === className &&
      node.initializer &&
      ts.isClassExpression(node.initializer)
    ) {
      found = node.initializer;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return found;
}

function findDefaultExportedClass(sourceFile: ts.SourceFile): ts.ClassLikeDeclaration | string | undefined {
  for (const statement of sourceFile.statements) {
    if (
      ts.isClassDeclaration(statement) &&
      hasModifier(statement, ts.SyntaxKind.ExportKeyword) &&
      hasModifier(statement, ts.SyntaxKind.DefaultKeyword)
    ) {
      return statement;
    }
    if (ts.isExportAssignment(statement) && !statement.isExportEquals) {
      if (ts.isClassExpression(statement.expression)) return statement.expression;
      if (ts.isIdentifier(statement.expression)) return statement.expression.text;
    }
  }
  return undefined;
}

function findRelativeImport(
  sourceFile: ts.SourceFile,
  localName: string,
): { specifier: string; importedName: string } | undefined {
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    if (!specifier.startsWith('.')) continue;
    const clause = statement.importClause;
    if (!clause) continue;
    if (clause.name?.text === localName) {
      return { specifier, importedName: 'default' };
    }
    const named = clause.namedBindings;
    if (!named || !ts.isNamedImports(named)) continue;
    for (const element of named.elements) {
      if (element.name.text === localName) {
        return { specifier, importedName: (element.propertyName ?? element.name).text };
      }
    }
  }
  return undefined;
}

function findRelativeNamespaceImport(sourceFile: ts.SourceFile, namespaceName: string): string | undefined {
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const specifier = statement.moduleSpecifier.text;
    if (!specifier.startsWith('.')) continue;
    const named = statement.importClause?.namedBindings;
    if (named && ts.isNamespaceImport(named) && named.name.text === namespaceName) {
      return specifier;
    }
  }
  return undefined;
}

function resolveClassHeritage(
  declaration: ts.ClassLikeDeclaration,
  sourceFile: ts.SourceFile,
  filePath: string,
  hops: number,
  visited: Set<string>,
  cache: Map<string, ts.SourceFile | null>,
): HeritageResolution {
  if (!declaration.heritageClauses) return { kind: 'unknown' };
  for (const clause of declaration.heritageClauses) {
    if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
    for (const type of clause.types) {
      const resolution = resolveHeritageInternal(type.expression, sourceFile, filePath, hops, visited, cache);
      if (resolution.kind !== 'unknown') return resolution;
    }
  }
  return { kind: 'unknown' };
}

function resolveExportedClass(
  targetFile: string,
  exportName: string,
  hops: number,
  visited: Set<string>,
  cache: Map<string, ts.SourceFile | null>,
): HeritageResolution {
  if (hops > MAX_RESOLUTION_HOPS) return { kind: 'unknown' };
  const resolvedPath = path.resolve(targetFile);
  const visitKey = `${resolvedPath}::${exportName}`;
  if (visited.has(visitKey)) return { kind: 'unknown' };
  visited.add(visitKey);

  const sourceFile = readSourceCached(resolvedPath, cache);
  if (!sourceFile) return { kind: 'unknown' };

  if (exportName === 'default') {
    const defaultExport = findDefaultExportedClass(sourceFile);
    if (typeof defaultExport === 'string') {
      const local = findLocalClass(sourceFile, defaultExport);
      if (local) return resolveClassHeritage(local, sourceFile, resolvedPath, hops, visited, cache);
    } else if (defaultExport) {
      return resolveClassHeritage(defaultExport, sourceFile, resolvedPath, hops, visited, cache);
    }
  } else {
    for (const statement of sourceFile.statements) {
      if (
        ts.isClassDeclaration(statement) &&
        statement.name?.text === exportName &&
        hasModifier(statement, ts.SyntaxKind.ExportKeyword)
      ) {
        return resolveClassHeritage(statement, sourceFile, resolvedPath, hops, visited, cache);
      }
      if (ts.isVariableStatement(statement) && hasModifier(statement, ts.SyntaxKind.ExportKeyword)) {
        for (const declaration of statement.declarationList.declarations) {
          if (
            ts.isIdentifier(declaration.name) &&
            declaration.name.text === exportName &&
            declaration.initializer &&
            ts.isClassExpression(declaration.initializer)
          ) {
            return resolveClassHeritage(declaration.initializer, sourceFile, resolvedPath, hops, visited, cache);
          }
        }
      }
    }
  }

  for (const statement of sourceFile.statements) {
    if (!ts.isExportDeclaration(statement)) continue;
    const moduleSpecifier =
      statement.moduleSpecifier && ts.isStringLiteral(statement.moduleSpecifier)
        ? statement.moduleSpecifier.text
        : undefined;
    if (statement.exportClause && ts.isNamedExports(statement.exportClause)) {
      for (const element of statement.exportClause.elements) {
        if (element.name.text !== exportName) continue;
        const localName = (element.propertyName ?? element.name).text;
        if (moduleSpecifier) {
          const nextFile = resolveRelativeTsModule(resolvedPath, moduleSpecifier);
          if (nextFile) return resolveExportedClass(nextFile, localName, hops + 1, visited, cache);
          return { kind: 'unknown' };
        }
        const local = findLocalClass(sourceFile, localName);
        if (local) return resolveClassHeritage(local, sourceFile, resolvedPath, hops, visited, cache);
        const imported = findRelativeImport(sourceFile, localName);
        if (imported) {
          const nextFile = resolveRelativeTsModule(resolvedPath, imported.specifier);
          if (nextFile) return resolveExportedClass(nextFile, imported.importedName, hops + 1, visited, cache);
        }
      }
    } else if (!statement.exportClause && moduleSpecifier) {
      const nextFile = resolveRelativeTsModule(resolvedPath, moduleSpecifier);
      if (!nextFile) continue;
      const resolution = resolveExportedClass(nextFile, exportName, hops + 1, visited, cache);
      if (resolution.kind !== 'unknown') return resolution;
    }
  }

  return { kind: 'unknown' };
}

function resolveHeritageInternal(
  expression: ts.Expression,
  sourceFile: ts.SourceFile,
  filePath: string,
  hops: number,
  visited: Set<string>,
  cache: Map<string, ts.SourceFile | null>,
): HeritageResolution {
  const bindings = effectDataBindings(sourceFile);
  const effectRoot = effectErrorRoot(expression, bindings);
  if (effectRoot) return { kind: 'effect', root: effectRoot };

  const builtin = builtinErrorBase(expression);
  if (builtin) return { kind: 'builtin', root: builtin, direct: hops === 0 };

  if (hops >= MAX_RESOLUTION_HOPS) return { kind: 'unknown' };

  const resolvedPath = path.resolve(filePath);
  if (ts.isIdentifier(expression)) {
    const localName = expression.text;
    const local = findLocalClass(sourceFile, localName);
    if (local) {
      const visitKey = `${resolvedPath}::local::${localName}`;
      if (visited.has(visitKey)) return { kind: 'unknown' };
      visited.add(visitKey);
      return resolveClassHeritage(local, sourceFile, resolvedPath, hops + 1, visited, cache);
    }
    const imported = findRelativeImport(sourceFile, localName);
    if (imported) {
      const targetFile = resolveRelativeTsModule(resolvedPath, imported.specifier);
      if (targetFile) {
        return resolveExportedClass(targetFile, imported.importedName, hops + 1, visited, cache);
      }
    }
    return { kind: 'unknown' };
  }

  if (ts.isPropertyAccessExpression(expression) && ts.isIdentifier(expression.expression)) {
    const specifier = findRelativeNamespaceImport(sourceFile, expression.expression.text);
    if (specifier) {
      const targetFile = resolveRelativeTsModule(resolvedPath, specifier);
      if (targetFile) {
        return resolveExportedClass(targetFile, expression.name.text, hops + 1, visited, cache);
      }
    }
  }

  return { kind: 'unknown' };
}

/** Resolves a class extends expression through the same file and relative imports to an Effect or builtin Error root. */
export function resolveHeritageExpression(
  expression: ts.Expression,
  sourceFile: ts.SourceFile,
  filePath: string,
  cache: Map<string, ts.SourceFile | null> = new Map(),
): HeritageResolution {
  return resolveHeritageInternal(expression, sourceFile, filePath, 0, new Set(), cache);
}

/** Returns every class in a source file whose extends heritage resolves to a builtin Error class. */
export function findEffectErrorViolations(
  sourceFile: ts.SourceFile,
  filePath: string,
  cache: Map<string, ts.SourceFile | null> = new Map(),
): EffectErrorViolation[] {
  const violations: EffectErrorViolation[] = [];
  const visit = (node: ts.Node): void => {
    if ((ts.isClassDeclaration(node) || ts.isClassExpression(node)) && node.heritageClauses) {
      for (const clause of node.heritageClauses) {
        if (clause.token !== ts.SyntaxKind.ExtendsKeyword) continue;
        for (const type of clause.types) {
          const resolution = resolveHeritageExpression(type.expression, sourceFile, filePath, cache);
          if (resolution.kind === 'builtin') {
            violations.push({
              className: node.name?.text ?? '(anonymous)',
              base: type.expression.getText(sourceFile),
              root: resolution.root,
              direct: resolution.direct,
            });
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return violations;
}

export const effectErrorClass: RuleDefinition = {
  preflight: true,
  rule: 'Error classes extend Effect Data.TaggedError or Schema.TaggedError',
  rationale:
    'Effect tagged errors carry structured fields, stable _tag discriminants, and single props-object constructors instead of ad-hoc Error subclasses.',
  check(filePath) {
    if (!isScopedErrorSourceFile(filePath)) return null;
    const cache = new Map<string, ts.SourceFile | null>();
    const sourceFile = readSourceCached(filePath, cache);
    if (!sourceFile) return null;
    const violations = findEffectErrorViolations(sourceFile, filePath, cache);
    if (violations.length === 0) return null;
    const details = violations
      .map((violation) =>
        violation.direct
          ? `${violation.className} extends ${violation.root}`
          : `${violation.className} extends ${violation.base} (resolves to ${violation.root})`,
      )
      .join(', ');
    return `Use Data.TaggedError (or Schema.TaggedError when a schema exists) with one props object instead of extending builtin errors: ${details}.`;
  },
};
