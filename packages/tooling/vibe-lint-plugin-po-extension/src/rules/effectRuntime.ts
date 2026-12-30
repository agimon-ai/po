// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { projectPath } from './manifestEntries.js';

const PACKAGE_MANIFEST_NAME = 'package.json';
const SOURCE_FILE_PATTERN = /\.(?:cts|mts|ts|tsx)$/;
const DECLARATION_FILE_PATTERN = /\.d\.(?:cts|mts|ts)$/;
const SKIPPED_ROOTS = ['dist/', 'node_modules/', 'coverage/'];

/** Retired containers: Effect is the only runtime, so these packages must not be declared or imported. */
const RETIRED_PACKAGES = ['@deepseek-ai/cordis', 'inversify', 'reflect-metadata'] as const;
/** Deleted authoring entry: every helper lives in @agimon-ai/po-core/pluginAbi. */
const RETIRED_MODULES = new Map([['@agimon-ai/po-core/extensionFile', 'import from @agimon-ai/po-core/pluginAbi']]);
/** Effect modules and exports the Po host model does not use. */
const BANNED_EFFECT_EXPORTS = new Set(['ServiceMap', 'LayerMap', 'LayerRef']);
const EFFECT_MODULE_PATTERN = /^effect(?:\/[A-Za-z]+)?$/;

interface Manifest {
  readonly dependencies?: Record<string, string>;
  readonly devDependencies?: Record<string, string>;
  readonly peerDependencies?: Record<string, string>;
  readonly optionalDependencies?: Record<string, string>;
}

function readManifest(filePath: string): Manifest | null {
  try {
    return JSON.parse(fs.readFileSync(filePath, 'utf8')) as Manifest;
  } catch {
    // An unreadable or malformed manifest is reported by the package-shape rule.
    return null;
  }
}

function isRetiredPackage(specifier: string): boolean {
  return RETIRED_PACKAGES.some((name) => specifier === name || specifier.startsWith(`${name}/`));
}

/** Findings for one source file: retired imports and banned Effect service and runtime APIs. */
export function effectRuntimeFindings(sourceFile: ts.SourceFile): string[] {
  const found = new Set<string>();
  const contextNames = new Set<string>();
  const runtimeNames = new Set<string>();
  const runtimeNamespaces = new Set<string>();
  const effectNamespaces = new Set<string>();

  const checkSpecifier = (specifier: string): void => {
    if (isRetiredPackage(specifier)) found.add(`${specifier} import`);
    const replacement = RETIRED_MODULES.get(specifier);
    if (replacement) found.add(`${specifier} import (${replacement})`);
    const effectModule = /^effect\/([A-Za-z]+)$/.exec(specifier)?.[1];
    if (effectModule && BANNED_EFFECT_EXPORTS.has(effectModule)) found.add(`effect ${effectModule}`);
  };

  for (const statement of sourceFile.statements) {
    const moduleSpecifier =
      (ts.isImportDeclaration(statement) || ts.isExportDeclaration(statement)) && statement.moduleSpecifier;
    if (!moduleSpecifier || !ts.isStringLiteral(moduleSpecifier)) continue;
    const specifier = moduleSpecifier.text;
    checkSpecifier(specifier);
    if (!EFFECT_MODULE_PATTERN.test(specifier)) continue;
    const bindings = ts.isImportDeclaration(statement) ? statement.importClause?.namedBindings : statement.exportClause;
    if (bindings && ts.isNamespaceImport(bindings)) {
      if (specifier === 'effect') effectNamespaces.add(bindings.name.text);
      if (specifier === 'effect/Context') contextNames.add(bindings.name.text);
      if (specifier === 'effect/Runtime') runtimeNamespaces.add(bindings.name.text);
    }
    if (bindings && (ts.isNamedImports(bindings) || ts.isNamedExports(bindings))) {
      for (const element of bindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (specifier !== 'effect') continue;
        if (BANNED_EFFECT_EXPORTS.has(imported)) found.add(`effect ${imported}`);
        if (imported === 'Context') contextNames.add(element.name.text);
        if (imported === 'Runtime') runtimeNamespaces.add(element.name.text);
      }
    }
  }

  const isContextNamespace = (node: ts.Expression): boolean =>
    (ts.isIdentifier(node) && contextNames.has(node.text)) ||
    (ts.isPropertyAccessExpression(node) &&
      node.name.text === 'Context' &&
      ts.isIdentifier(node.expression) &&
      effectNamespaces.has(node.expression.text));

  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node) && node.arguments[0] && ts.isStringLiteralLike(node.arguments[0])) {
      const callee = node.expression;
      if (callee.kind === ts.SyntaxKind.ImportKeyword || (ts.isIdentifier(callee) && callee.text === 'require'))
        checkSpecifier(node.arguments[0].text);
    }
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'Tag' && isContextNamespace(node.expression))
      found.add('Context.Tag (use Context.Service)');
    if (
      ts.isPropertyAccessExpression(node) &&
      BANNED_EFFECT_EXPORTS.has(node.name.text) &&
      ts.isIdentifier(node.expression) &&
      effectNamespaces.has(node.expression.text)
    )
      found.add(`effect ${node.name.text}`);
    if (ts.isTypeReferenceNode(node)) {
      const typeName = node.typeName;
      const isRuntime =
        (ts.isIdentifier(typeName) && runtimeNames.has(typeName.text)) ||
        (ts.isQualifiedName(typeName) &&
          typeName.right.text === 'Runtime' &&
          ts.isIdentifier(typeName.left) &&
          runtimeNamespaces.has(typeName.left.text));
      if (isRuntime) found.add('Runtime<R> (the host owns the runtime per scope)');
    }
    ts.forEachChild(node, visit);
  };
  for (const statement of sourceFile.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    if (statement.moduleSpecifier.text !== 'effect/Runtime') continue;
    const bindings = statement.importClause?.namedBindings;
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements)
        if ((element.propertyName ?? element.name).text === 'Runtime') runtimeNames.add(element.name.text);
    }
  }
  visit(sourceFile);
  return [...found].sort();
}

export const effectRuntimeOnly: RuleDefinition = {
  preflight: true,
  rule: 'Effect is the only composition runtime: no Cordis, inversify, reflect-metadata, extensionFile, Context.Tag, ServiceMap, LayerMap, LayerRef or Runtime<R>',
  rationale:
    'The host owns one Effect scope per level (host, workspace, session) and reloads a plugin by closing its scope. A second container (Cordis, inversify) splits service discovery and lifecycle, the deleted extensionFile entry no longer exists, and the retired Effect service and runtime APIs bypass the Context.Service keys and host-owned runtime the plugin ABI relies on.',
  check(filePath, configRoot) {
    const relativePath = projectPath(filePath, configRoot);
    if (!relativePath || SKIPPED_ROOTS.some((root) => relativePath.startsWith(root))) return null;
    if (!fs.existsSync(filePath)) return null;
    if (path.basename(filePath) === PACKAGE_MANIFEST_NAME) {
      if (relativePath !== PACKAGE_MANIFEST_NAME) return null;
      const manifest = readManifest(filePath);
      if (!manifest) return null;
      const declared = RETIRED_PACKAGES.filter((name) =>
        [
          manifest.dependencies,
          manifest.devDependencies,
          manifest.peerDependencies,
          manifest.optionalDependencies,
        ].some((deps) => deps?.[name] !== undefined),
      );
      return declared.length > 0
        ? `Remove ${declared.join(', ')}; Effect (effect) is the only runtime. Drop experimentalDecorators and emitDecoratorMetadata from tsconfig.json if they were only for inversify.`
        : null;
    }
    if (!SOURCE_FILE_PATTERN.test(relativePath) || DECLARATION_FILE_PATTERN.test(relativePath)) return null;
    const sourceFile = ts.createSourceFile(filePath, fs.readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest, true);
    const findings = effectRuntimeFindings(sourceFile);
    return findings.length > 0
      ? `Retired runtime API: ${findings.join('; ')}. Declare services with defineServiceContract or Context.Service and compose them through defineRoot from @agimon-ai/po-core/pluginAbi.`
      : null;
  },
};
