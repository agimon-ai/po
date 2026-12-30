import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import type { Path } from 'effect';
import ts from 'typescript';

import type { RuleDefinition } from '../../types/vibeLint';

const LIQUID_SUFFIX = '.liquid';
const SOURCE_EXTENSIONS = ['.ts', '.tsx', '.cts', '.mts', '.js', '.jsx', '.cjs', '.mjs'] as const;
const COMPONENT_EXTENSIONS = ['.tsx', '.jsx'] as const;
const CAMEL_CASE = /^[a-z][a-zA-Z0-9]*$/;
const PASCAL_CASE = /^[A-Z][a-zA-Z0-9]*$/;
/**
 * A companion file is named after the module it accompanies, not after anything it
 * exports itself: `PtyHost.test.ts` tests `PtyHost.ts` and exports nothing called PtyHost.
 * Requiring a matching export here would flag every test of a class-per-file service.
 */
const COMPANION_SEGMENTS = new Set(['test', 'spec', 'stories', 'd']);

/**
 * Router conventions own these: `[id].tsx`, `[...slug].tsx`, `_layout.tsx`, `+not-found.tsx`.
 * The expo plugin's camelcase-route-files rule covers route file naming.
 */
function isRouterSegment(stem: string): boolean {
  return !/^[a-zA-Z]/.test(stem);
}

/**
 * Templates are judged by the extension they generate: `command.ts.liquid` is a TypeScript
 * file, `vibe-lint.config.yaml.liquid` is not. Without stripping the suffix first, the
 * latter's kebab stem gets reported even though this rule has no say over YAML filenames.
 */
function stripLiquid(filePath: string): string {
  return filePath.endsWith(LIQUID_SUFFIX) ? filePath.slice(0, -LIQUID_SUFFIX.length) : filePath;
}

async function exportedNames(filePath: string, fs: FileSystem): Promise<Set<string>> {
  const names = new Set<string>();
  if (!getOrThrow(await fs.exists(filePath, BACKGROUND_CONTEXT))) return names;
  const sourceFile = ts.createSourceFile(
    filePath,
    getOrThrow(await fs.readTextFile(filePath, BACKGROUND_CONTEXT)),
    ts.ScriptTarget.Latest,
    true,
  );
  const isExported = (node: ts.Node): boolean =>
    ts.canHaveModifiers(node) &&
    (ts.getModifiers(node) ?? []).some((modifier) => modifier.kind === ts.SyntaxKind.ExportKeyword);

  for (const statement of sourceFile.statements) {
    if (
      (ts.isClassDeclaration(statement) ||
        ts.isInterfaceDeclaration(statement) ||
        ts.isTypeAliasDeclaration(statement) ||
        ts.isEnumDeclaration(statement) ||
        ts.isFunctionDeclaration(statement)) &&
      statement.name &&
      isExported(statement)
    ) {
      names.add(statement.name.text);
    } else if (ts.isVariableStatement(statement) && isExported(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        if (ts.isIdentifier(declaration.name)) names.add(declaration.name.text);
      }
    } else if (
      ts.isExportDeclaration(statement) &&
      statement.exportClause &&
      ts.isNamedExports(statement.exportClause)
    ) {
      for (const element of statement.exportClause.elements) names.add(element.name.text);
    }
  }
  return names;
}

export function createFileNamingConvention(fs: FileSystem, path: Path.Path): RuleDefinition {
  return {
    preflight: true,
    rule: 'Source filenames use camelCase. PascalCase is allowed only when the file exports a symbol of the same name; React component files (.tsx/.jsx) are always PascalCase. Never kebab-case or snake_case',
    rationale:
      'A filename convention is only worth having if it is checked. Left to prose, one directory ends up holding backgroundWork.ts, background-work.ts and BackgroundWork.ts, and neither a reader nor a rename script can tell which form a module uses. Tying the PascalCase exception to a matching exported symbol keeps class-per-file modules readable without turning the exception into a loophole.',
    async check(filePath) {
      const sourcePath = stripLiquid(filePath);
      const extension = path.extname(sourcePath);
      if (!SOURCE_EXTENSIONS.includes(extension as (typeof SOURCE_EXTENSIONS)[number])) return null;

      // `piArgs.test.ts` is stem `piArgs` plus suffix `test`. Validating every segment keeps
      // the rule correct for new suffixes without maintaining an allowlist of known ones.
      const segments = path.basename(sourcePath, extension).split('.');
      const stem = segments[0] ?? '';
      if (isRouterSegment(stem)) return null;

      const malformed = segments.filter((segment) => !CAMEL_CASE.test(segment) && !PASCAL_CASE.test(segment));
      if (malformed.length > 0) {
        const quoted = malformed.map((segment) => `"${segment}"`).join(', ');
        return `Filename "${path.basename(filePath)}" must use camelCase: ${quoted} is neither camelCase nor PascalCase.`;
      }

      if (!PASCAL_CASE.test(stem)) return null;
      if (COMPONENT_EXTENSIONS.includes(extension as (typeof COMPONENT_EXTENSIONS)[number])) return null;
      if (segments.slice(1).some((segment) => COMPANION_SEGMENTS.has(segment))) return null;
      if ((await exportedNames(sourcePath, fs)).has(stem)) return null;

      return `Filename "${path.basename(filePath)}" is PascalCase but exports no symbol named "${stem}". Rename it to camelCase, or export a class, interface, type, or function of that name.`;
    },
  };
}
