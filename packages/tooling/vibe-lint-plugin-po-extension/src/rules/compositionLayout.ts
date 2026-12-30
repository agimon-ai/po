// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { projectPath } from './manifestEntries.js';

const FORBIDDEN_PATH = /^src\/(?:adapters|container|containers|commands|providers)(?:\/|$)/u;

function rejectsMethod(statement: ts.Statement | undefined): boolean {
  if (!statement || !ts.isReturnStatement(statement)) return false;
  const response = statement.expression;
  if (!response || !ts.isNewExpression(response) || response.expression.getText() !== 'Response') return false;
  const options = response.arguments?.[1];
  return (
    !!options &&
    ts.isObjectLiteralExpression(options) &&
    options.properties.some(
      (property) =>
        ts.isPropertyAssignment(property) &&
        property.name.getText() === 'status' &&
        property.initializer.getText() === '405',
    )
  );
}

function savedSessionViolation(source: ts.SourceFile, loader: ts.FunctionDeclaration): string | null {
  const lazy =
    'Keep apiContracts lightweight: forward schemas, use type-only imports and dynamically import runtime code inside export async function loadSavedSessionApi.';
  for (const statement of source.statements) {
    if (statement === loader || (ts.isImportDeclaration(statement) && statement.importClause?.isTypeOnly)) continue;
    if (
      ts.isExportDeclaration(statement) &&
      statement.moduleSpecifier &&
      ts.isStringLiteral(statement.moduleSpecifier) &&
      (statement.isTypeOnly || statement.moduleSpecifier.text.startsWith('../schemas/'))
    )
      continue;
    return lazy;
  }
  if (
    !loader.body ||
    loader.name?.text !== 'loadSavedSessionApi' ||
    loader.asteriskToken ||
    !loader.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword) ||
    !loader.modifiers.some((m) => m.kind === ts.SyntaxKind.AsyncKeyword) ||
    loader.modifiers.some((m) => m.kind === ts.SyntaxKind.DefaultKeyword)
  )
    return lazy;

  const guard = loader.body.statements.find(ts.isIfStatement);
  const condition = guard?.expression;
  const rejection = guard && ts.isBlock(guard.thenStatement) ? guard.thenStatement.statements[0] : guard?.thenStatement;
  if (
    !guard ||
    !condition ||
    !ts.isBinaryExpression(condition) ||
    condition.operatorToken.kind !== ts.SyntaxKind.ExclamationEqualsEqualsToken ||
    !ts.isPropertyAccessExpression(condition.left) ||
    condition.left.name.text !== 'method' ||
    !/^(?:input\.)?request$/u.test(condition.left.expression.getText(source)) ||
    !ts.isStringLiteral(condition.right) ||
    condition.right.text !== 'GET' ||
    !rejectsMethod(rejection)
  ) {
    return "Saved session reads are GET-only. Return a 405 Response for request.method !== 'GET' before loading runtime code.";
  }
  const imports: ts.CallExpression[] = [];
  function visit(node: ts.Node): void {
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) imports.push(node);
    ts.forEachChild(node, visit);
  }
  visit(loader);
  return imports.length && imports.every((call) => call.pos >= guard.end) ? null : lazy;
}

export const compositionLayout: RuleDefinition = {
  preflight: true,
  rule: 'Composed packages use direct extension entries and flat public exports',
  rationale:
    'Extensions are host entries; public exports expose selected shared APIs. Old adapters and containers must not remain as alternate implementations.',
  check(filePath, configRoot) {
    const relative = projectPath(filePath, configRoot);
    if (!relative) return null;
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) return null;
    if (FORBIDDEN_PATH.test(relative)) {
      return `Forbidden composition path ${relative}. Use controllers, services, models, tools, extensions, and flat public exports.`;
    }
    if (!relative.startsWith('src/exports/')) return null;
    if (relative.slice('src/exports/'.length).includes('/')) {
      return `Nested export path ${relative} is forbidden. Keep public entries directly under src/exports.`;
    }
    if (!/\.[cm]?tsx?(?:\.liquid)?$/u.test(relative))
      return `Export entry ${relative} must be a TypeScript forwarding module.`;
    const template = relative === 'src/exports/apiContracts.ts.liquid';
    const text = fs.readFileSync(filePath, 'utf8');
    // A Liquid topic can be part of an identifier, not just a module path.
    const source = ts.createSourceFile(
      filePath,
      template ? text.replace(/\{\{ topic \| (?:camelCase|pascalCase) \}\}/gu, 'Example') : text,
      ts.ScriptTarget.Latest,
      true,
    );
    if (template || relative === 'src/exports/apiContracts.ts') {
      const loader = source.statements.find(ts.isFunctionDeclaration);
      if (loader) return savedSessionViolation(source, loader);
      for (const statement of source.statements) {
        if (
          ts.isExportDeclaration(statement) &&
          statement.exportClause &&
          ts.isNamedExports(statement.exportClause) &&
          statement.exportClause.elements.some((element) => element.name.text === 'loadSavedSessionApi')
        )
          return 'Declare loadSavedSessionApi locally and dynamically import runtime code.';
      }
    }
    return source.statements.length > 0 &&
      source.statements.every(
        (statement) =>
          ts.isExportDeclaration(statement) &&
          statement.moduleSpecifier !== undefined &&
          ts.isStringLiteralLike(statement.moduleSpecifier) &&
          !statement.moduleSpecifier.getText(source).match(/^['"]\.\.\/extensions\//u),
      )
      ? null
      : 'src/exports entries forward shared public APIs only; move extension entries into src/extensions.';
  },
};
