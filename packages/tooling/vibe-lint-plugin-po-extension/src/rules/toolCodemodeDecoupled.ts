// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

const CODEMODE_PACKAGE = '@agimon-ai/po-codemode';
const CODEMODE_SPECIFIER = /^@agimon-ai\/po-codemode(?:\/|$)/u;
const PO_CORE_SPECIFIER = /^@agimon-ai\/po-core(?:\/|$)/u;
/** po-core subpaths whose contracts a direct tool must never value-import. */
const CONTRACT_SPECIFIER = /^@agimon-ai\/po-core\/(?:codemode|shell)$/u;
const EXEMPT_PACKAGE = /(?:^|\/)packages\/(?:foundations\/po-codemode|cli\/[^/]+)\//u;
const CODEMODE_EXPORTS = /(?:^|\/)packages\/foundations\/po-codemode\/src\/exports\/[^/]+\.[cm]?[jt]sx?$/u;
/** The pure contract files: interfaces, service ids and defineServiceContract tags only. */
const CORE_CONTRACT = /(?:^|\/)packages\/core\/po-core\/src\/(?:schemas|exports)\/(?:codemode|shell)\.ts$/u;
const SOURCE_IN_SRC = /(?:^|\/)src\//u;
const SOURCE_EXTENSION = /\.[cm]?[jt]sx?$/u;
const IGNORED_SOURCE = /\/(?:tests?|dist|node_modules)\/|\.(?:test|d)\.[cm]?[jt]sx?$/u;
const DIRECT_TOOL_PATH = /(?:^|\/)tool\/(?!_(?:lib|components)\/)[^/]+\.[cm]?[jt]sx?$/u;
/** Transient staging folders created while packing a package; never real manifests. */
const STAGING_DIR = /\/\.po-package-[^/]+\//u;
const SERVICE_ID = /^PO_[A-Z0-9_]+_SERVICE$/u;
const CONTRACT_ID = /^PO_[A-Z0-9_]+_CONTRACT$/u;

interface ImportRef {
  readonly specifier: string;
  readonly isTypeOnly: boolean;
  readonly names: readonly string[];
}

function isTypeOnlyImportDeclaration(node: ts.ImportDeclaration): boolean {
  const clause = node.importClause;
  if (!clause) return false;
  if (clause.isTypeOnly) return true;
  if (clause.name) return false;
  const bindings = clause.namedBindings;
  if (!bindings || !ts.isNamedImports(bindings)) return false;
  return bindings.elements.length > 0 && bindings.elements.every((el) => el.isTypeOnly);
}

function isTypeOnlyExportDeclaration(node: ts.ExportDeclaration): boolean {
  if (node.isTypeOnly) return true;
  const clause = node.exportClause;
  if (!clause || !ts.isNamedExports(clause)) return false;
  return clause.elements.length > 0 && clause.elements.every((el) => el.isTypeOnly);
}

function namedElements(node: ts.ImportDeclaration | ts.ExportDeclaration): string[] {
  if (ts.isImportDeclaration(node)) {
    const bindings = node.importClause?.namedBindings;
    if (!bindings || !ts.isNamedImports(bindings)) return [];
    return bindings.elements.filter((el) => !el.isTypeOnly).map((el) => (el.propertyName ?? el.name).text);
  }
  const clause = node.exportClause;
  if (!clause || !ts.isNamedExports(clause)) return [];
  return clause.elements.filter((el) => !el.isTypeOnly).map((el) => (el.propertyName ?? el.name).text);
}

function collectImports(source: ts.SourceFile, pattern: RegExp): ImportRef[] {
  const found: ImportRef[] = [];
  const add = (node: ts.Node | undefined, isTypeOnly: boolean, names: readonly string[] = []): void => {
    if (node && ts.isStringLiteralLike(node) && pattern.test(node.text))
      found.push({ specifier: node.text, isTypeOnly, names });
  };
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node)) add(node.moduleSpecifier, isTypeOnlyImportDeclaration(node), namedElements(node));
    else if (ts.isExportDeclaration(node))
      add(node.moduleSpecifier, isTypeOnlyExportDeclaration(node), namedElements(node));
    else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) add(node.argument.literal, true);
    else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference))
      add(node.moduleReference.expression, false);
    else if (
      ts.isCallExpression(node) &&
      (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
        (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
    )
      add(node.arguments[0], false);
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function isDirectToolModule(normalizedPath: string, source: ts.SourceFile): boolean {
  if (DIRECT_TOOL_PATH.test(normalizedPath)) return true;
  let importsCoreToolHelper = false;
  let followsCodemode = false;
  const visit = (node: ts.Node): void => {
    if (
      ts.isImportDeclaration(node) &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      node.moduleSpecifier.text.startsWith('@agimon-ai/po-core') &&
      node.importClause?.namedBindings &&
      ts.isNamedImports(node.importClause.namedBindings)
    ) {
      for (const el of node.importClause.namedBindings.elements) {
        const imported = (el.propertyName ?? el.name).text;
        if (imported === 'defineServerTool' || imported === 'defineTool') importsCoreToolHelper = true;
      }
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      node.expression.name.text === 'follow' &&
      node.arguments[0] &&
      ts.isIdentifier(node.arguments[0]) &&
      node.arguments[0].text === 'PO_CODEMODE_CONTRACT'
    ) {
      followsCodemode = true;
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return importsCoreToolHelper && !followsCodemode;
}

/** `defineServiceContract<T>()(ID, { ... })`: the only call a pure contract file may make. */
function isServiceContractCall(node: ts.Expression): boolean {
  if (!ts.isCallExpression(node) || !ts.isCallExpression(node.expression)) return false;
  const factory = node.expression.expression;
  return ts.isIdentifier(factory) && factory.text === 'defineServiceContract' && node.expression.arguments.length === 0;
}

/** Why a po-core contract file is not pure, or undefined when it holds only types, service ids and contract tags. */
function contractImpurity(source: ts.SourceFile): string | undefined {
  for (const stmt of source.statements) {
    if (ts.isImportDeclaration(stmt) || ts.isExportDeclaration(stmt)) {
      const specifier = stmt.moduleSpecifier;
      if (!specifier || !ts.isStringLiteralLike(specifier)) continue;
      const text = specifier.text;
      if (text.startsWith('node:')) return `imports ${text}`;
      if (CODEMODE_SPECIFIER.test(text)) return `imports ${text}`;
      if (PO_CORE_SPECIFIER.test(text)) return `imports its own package as ${text}; use a relative path`;
      const relative = text.startsWith('.');
      const typeOnly = ts.isImportDeclaration(stmt)
        ? isTypeOnlyImportDeclaration(stmt)
        : isTypeOnlyExportDeclaration(stmt);
      if (!relative && !typeOnly) return `value-imports ${text}`;
      continue;
    }
    if (ts.isInterfaceDeclaration(stmt) || ts.isTypeAliasDeclaration(stmt)) continue;
    if (ts.isVariableStatement(stmt)) {
      if ((stmt.declarationList.flags & ts.NodeFlags.Const) === 0) return 'declares a mutable variable';
      for (const decl of stmt.declarationList.declarations) {
        const name = ts.isIdentifier(decl.name) ? decl.name.text : '';
        const init = decl.initializer;
        if (SERVICE_ID.test(name) && init && ts.isStringLiteralLike(init)) continue;
        if (CONTRACT_ID.test(name) && init && isServiceContractCall(init)) continue;
        return `declares ${name || 'a value'}, which is neither a PO_*_SERVICE string nor a defineServiceContract tag`;
      }
      continue;
    }
    if (ts.isFunctionDeclaration(stmt)) return `declares function ${stmt.name?.text ?? '(anonymous)'}`;
    if (ts.isClassDeclaration(stmt)) return `declares class ${stmt.name?.text ?? '(anonymous)'}`;
    return `contains a ${ts.SyntaxKind[stmt.kind]} statement`;
  }
  return undefined;
}

function checkManifest(filePath: string): string | null {
  try {
    const manifest = JSON.parse(fs.readFileSync(filePath, 'utf8')) as {
      dependencies?: Record<string, unknown>;
      peerDependencies?: Record<string, unknown>;
      peerDependenciesMeta?: Record<string, { optional?: unknown }>;
    };
    if (manifest.dependencies && typeof manifest.dependencies === 'object' && CODEMODE_PACKAGE in manifest.dependencies)
      return 'package.json lists @agimon-ai/po-codemode in runtime dependencies. Import contracts from @agimon-ai/po-core/codemode or /shell instead, and keep @agimon-ai/po-codemode in devDependencies for tests.';
    if (
      manifest.peerDependencies &&
      typeof manifest.peerDependencies === 'object' &&
      CODEMODE_PACKAGE in manifest.peerDependencies &&
      manifest.peerDependenciesMeta?.[CODEMODE_PACKAGE]?.optional !== true
    )
      return 'package.json lists @agimon-ai/po-codemode in peerDependencies without peerDependenciesMeta["@agimon-ai/po-codemode"].optional = true.';
  } catch {
    return null;
  }
  return null;
}

export const toolCodemodeDecoupled: RuleDefinition = {
  preflight: true,
  rule: 'Packages outside po-codemode and cli never import @agimon-ai/po-codemode in src/** and take code-mode and shell contracts from @agimon-ai/po-core/codemode and /shell (type-only in direct tool modules); those po-core files stay pure contracts, and po-codemode exports never re-export po-core',
  rationale:
    'po-core holds only the code-mode and shell contracts (interfaces, service ids, defineServiceContract tags) so every plugin can depend on them without pulling code-mode logic; po-codemode owns all parsing, argument recovery and policy and exposes only what it owns. Consumers keep @agimon-ai/po-codemode as a devDependency for tests (or an optional peer), never a runtime dependency.',
  check(filePath) {
    const normalized = filePath.replaceAll('\\', '/');
    if (STAGING_DIR.test(normalized) || !fs.existsSync(filePath)) return null;
    if (CODEMODE_EXPORTS.test(normalized)) {
      const source = ts.createSourceFile(filePath, fs.readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest, true);
      const reexports = source.statements
        .filter(ts.isExportDeclaration)
        .map((stmt) => stmt.moduleSpecifier)
        .filter(
          (spec): spec is ts.StringLiteral =>
            !!spec && ts.isStringLiteralLike(spec) && PO_CORE_SPECIFIER.test(spec.text),
        )
        .map((spec) => spec.text);
      if (reexports.length)
        return `po-codemode exports re-export ${[...new Set(reexports)].sort().join(', ')}. Consumers import po-core contracts from po-core directly; po-codemode exports only what it owns.`;
      return null;
    }
    if (EXEMPT_PACKAGE.test(normalized)) return null;

    if (normalized === 'package.json' || normalized.endsWith('/package.json')) return checkManifest(filePath);

    if (!SOURCE_IN_SRC.test(normalized) || !SOURCE_EXTENSION.test(normalized) || IGNORED_SOURCE.test(normalized))
      return null;

    const text = fs.readFileSync(filePath, 'utf8');

    if (CORE_CONTRACT.test(normalized)) {
      const impurity = contractImpurity(ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true));
      return impurity
        ? `po-core code-mode and shell contract files hold only interfaces, PO_*_SERVICE ids and defineServiceContract tags, but this file ${impurity}. Keep code-mode logic in @agimon-ai/po-codemode.`
        : null;
    }

    const mentionsCodemode = text.includes(CODEMODE_PACKAGE);
    const mentionsContracts = /@agimon-ai\/po-core\/(?:codemode|shell)['"]/u.test(text);
    if (!mentionsCodemode && !mentionsContracts) return null;
    const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);

    const codemodeImports = mentionsCodemode ? collectImports(source, CODEMODE_SPECIFIER) : [];
    if (codemodeImports.length) {
      const specifiers = [...new Set(codemodeImports.map((entry) => entry.specifier))].sort();
      return `Imports ${specifiers.join(', ')} in src/. Take code-mode contracts from @agimon-ai/po-core/codemode, shell contracts from @agimon-ai/po-core/shell and codemodeToolContext from @agimon-ai/po-core/toolOutput; @agimon-ai/po-codemode is only for packages/foundations/po-codemode, packages/cli/*, and tests/**.`;
    }

    const contractValues = collectImports(source, CONTRACT_SPECIFIER).flatMap((entry) =>
      entry.isTypeOnly ? [] : entry.names.filter((name) => CONTRACT_ID.test(name) || SERVICE_ID.test(name)),
    );
    if (contractValues.length && isDirectToolModule(normalized, source)) {
      return `Direct tool module value-imports ${[...new Set(contractValues)].sort().join(', ')}. Use "import type" only in direct tool modules; reserve contract values for namespace factories and session roots that register inside their PO_CODEMODE_CONTRACT follower.`;
    }

    return null;
  },
};
