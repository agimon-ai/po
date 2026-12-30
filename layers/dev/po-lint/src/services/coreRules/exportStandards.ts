import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';
import { minimatch } from 'minimatch';
import ts from 'typescript';

import type { RuleDefinition } from '../../types/vibeLint';

const TYPESCRIPT_EXTENSIONS = ['.ts', '.tsx', '.mts', '.cts'] as const;

/**
 * A type-only import is erased at build time, so it creates no runtime edge
 * between boundaries and cannot cause a cycle or drag one module's
 * dependencies into another.
 */
function isTypeOnly(node: ts.ImportDeclaration | ts.ExportDeclaration): boolean {
  if (ts.isExportDeclaration(node)) return node.isTypeOnly;
  const clause = node.importClause;
  if (clause === undefined) return false;
  if (clause.isTypeOnly) return true;
  const bindings = clause.namedBindings;
  return (
    clause.name === undefined &&
    bindings !== undefined &&
    ts.isNamedImports(bindings) &&
    bindings.elements.length > 0 &&
    bindings.elements.every((element) => element.isTypeOnly)
  );
}

function collectModuleSpecifiers(sourceFile: ts.SourceFile): string[] {
  const specifiers: string[] = [];
  const visit = (node: ts.Node): void => {
    if (
      (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) &&
      node.moduleSpecifier &&
      ts.isStringLiteralLike(node.moduleSpecifier) &&
      !isTypeOnly(node)
    ) {
      specifiers.push(node.moduleSpecifier.text);
    } else if (ts.isCallExpression(node) && node.arguments.length === 1) {
      const argument = node.arguments[0];
      const isDynamicImport = node.expression.kind === ts.SyntaxKind.ImportKeyword;
      const isRequire = ts.isIdentifier(node.expression) && node.expression.text === 'require';
      if ((isDynamicImport || isRequire) && argument && ts.isStringLiteralLike(argument)) {
        specifiers.push(argument.text);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return specifiers;
}

async function resolveImportTarget(
  filePath: string,
  specifier: string,
  fs: FileSystem,
  path: Path.Path,
): Promise<string> {
  const unresolved = path.resolve(path.dirname(filePath), specifier);
  const extension = path.extname(unresolved);
  const candidates = extension
    ? [
        unresolved,
        ...(extension === '.js' ? TYPESCRIPT_EXTENSIONS.map((suffix) => unresolved.slice(0, -3) + suffix) : []),
      ]
    : [
        unresolved,
        ...TYPESCRIPT_EXTENSIONS.map((suffix) => unresolved + suffix),
        ...TYPESCRIPT_EXTENSIONS.map((suffix) => path.join(unresolved, `index${suffix}`)),
      ];
  for (const candidate of candidates) {
    if (getOrThrow(await fs.exists(candidate, BACKGROUND_CONTEXT))) return candidate;
  }
  return unresolved;
}

function normalizeProjectPath(path: Path.Path, filePath: string, configRoot: string): string | null {
  const root = path.resolve(configRoot);
  const target = path.resolve(filePath);
  if (target !== root && !target.startsWith(root + path.sep)) return null;
  return path.relative(root, target).split(path.sep).join('/');
}

export function createBoundaryImportAllowlist(fs: FileSystem, path: Path.Path): RuleDefinition {
  return {
    preflight: true,
    rule: 'Relative imports must target a path allowed by the source file boundary allowedImports list',
    rationale:
      'Boundary import allowlists keep package domains independent while leaving package and platform imports unaffected.',
    async check(filePath, configRoot, context) {
      const allowedImports = context?.boundary?.allowedImports;
      if (!allowedImports || allowedImports.length === 0 || !getOrThrow(await fs.exists(filePath, BACKGROUND_CONTEXT)))
        return null;
      const source = getOrThrow(await fs.readTextFile(filePath, BACKGROUND_CONTEXT));
      const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest, true);
      const entries = await Promise.all(
        collectModuleSpecifiers(sourceFile)
          .filter((specifier) => specifier.startsWith('.'))
          .map(async (specifier) => ({
            specifier,
            target: normalizeProjectPath(path, await resolveImportTarget(filePath, specifier, fs, path), configRoot),
          })),
      );
      const blocked = entries.filter((entry): entry is { specifier: string; target: string } => {
        const target = entry.target;
        return target !== null && !allowedImports.some((pattern) => minimatch(target, pattern));
      });
      if (blocked.length === 0) return null;
      return `Boundary "${context.boundary?.boundary ?? 'unknown'}" does not allow: ${blocked.map((entry) => `${entry.specifier} (${entry.target})`).join(', ')}`;
    },
  };
}

export const noDefaultExport: RuleDefinition = {
  rule: 'Use named exports; a host-required default entry may only alias an already named export',
  rationale:
    'Named definitions preserve IDE refactoring and direct imports. Framework host contracts can retain their required default entry without creating an anonymous or default-only API.',
  passExamples: [
    `export class UserService { /* ... */ }`,
    `export function calculateTotal(items: Item[]): number { /* ... */ }`,
    `export const API_ENDPOINTS = { /* ... */ } as const;`,
    `export function activate(api: HostApi): void { /* ... */ }\nexport { activate as default };`,
  ],
  failExamples: [`export default class UserService {}`, `export default function calculateTotal() {}`],
};

export const barrelPureReexport: RuleDefinition = {
  rule: 'Barrel files (index.ts) must only contain re-exports , no logic, no side effects',
  rationale:
    'Barrel files are API surface aggregators. Adding logic or side effects makes them unpredictable and breaks tree-shaking.',
  passExamples: [
    `export { UserService } from './userService';`,
    `export type { User, Order } from './types';`,
    `export * from './helpers';`,
  ],
  failExamples: [
    `import { UserService } from './user';\nexport const userService = new UserService();`,
    `import './polyfills';`,
  ],
};

export const directExportOnly: RuleDefinition = {
  rule: 'Export declarations at point of definition; host-required default aliases may reference an already named export',
  rationale:
    'Deferred named exports scatter the public API. A default alias for a framework host contract is explicit compatibility metadata, not a second definition.',
  passExamples: [
    `export class UserService {}`,
    `export function activate(api: HostApi): void { /* ... */ }\nexport { activate as default };`,
  ],
  failExamples: [`class UserService {}\nexport { UserService };`],
};

export const noPackageReexportInApps: RuleDefinition = {
  rule: 'Application files (apps/**) must not create re-export-only modules that just forward exports from workspace packages , import the package directly instead',
  rationale:
    'Re-export wrappers in apps add indirection without value. Consumers should import directly from the workspace package (e.g., @acme/backend-e2e/helpers/mcp) rather than through a local proxy file that only contains export { ... } from statements.',
  passExamples: [
    `import { initMcpSession, callTool } from '@acme/backend-e2e/helpers/mcp';`,
    `import { TIMEOUTS } from '@acme/backend-e2e';`,
  ],
  failExamples: [
    `// apps/my-e2e/tests/helpers/mcp.ts\nexport { initMcpSession, callTool } from '@acme/backend-e2e/helpers/mcp';`,
    `// apps/my-app/src/utils/theme.ts\nexport * from '@acme/frontend-shared-theme';`,
  ],
};

export const noNamespaceReexport: RuleDefinition = {
  rule: 'Never use namespace re-exports (export * as). Plain export * from is allowed only in barrel files. Explicit named re-exports such as export { Foo, Bar } from are always allowed and must not be reported',
  rationale: 'Namespace re-exports defeat tree-shaking and create unnecessary nesting in the consumer API.',
  passExamples: [`export * from './userUtils';`, `export { helperA, helperB } from './helpers';`],
  failExamples: [`export * as UserUtils from './userUtils';`],
};
