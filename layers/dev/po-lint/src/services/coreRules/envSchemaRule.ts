import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import ts from 'typescript';

import type { RuleDefinition } from '../../types/vibeLint';

// Inspect the literal shape without importing or executing workspace modules.
function scalar(value: ts.Expression, source: ts.SourceFile): boolean {
  if (ts.isPropertyAccessExpression(value))
    return ['Schema.String', 'Schema.Number', 'Schema.Boolean'].includes(value.getText(source));
  if (!ts.isCallExpression(value) || !ts.isPropertyAccessExpression(value.expression) || value.arguments.length !== 1)
    return false;
  const call = value.expression;
  const [arg] = value.arguments;
  if (!arg) return false;
  if (call.getText(source) === 'Schema.optional') return scalar(arg, source);
  if (call.name.text === 'annotate' && ts.isObjectLiteralExpression(arg)) return scalar(call.expression, source);
  if (
    call.name.text === 'check' &&
    ts.isCallExpression(arg) &&
    arg.expression.getText(source) === 'Schema.isMinLength' &&
    arg.arguments.length === 1 &&
    arg.arguments[0] &&
    ts.isNumericLiteral(arg.arguments[0])
  )
    return scalar(call.expression, source);
  return (
    call.getText(source) === 'Schema.Literals' &&
    ts.isArrayLiteralExpression(arg) &&
    arg.elements.length > 0 &&
    arg.elements.every(ts.isStringLiteral)
  );
}

export function createEnvSchemaRule(fs: FileSystem): RuleDefinition {
  return {
    preflight: true,
    rule: 'Export ConfigSchema as a static Schema.Struct of environment fields.',
    rationale: 'Po-Lint must be able to enumerate template fields without running workspace code.',
    async check(filePath) {
      if (filePath.split(/[\\/]/u).pop() !== 'envSchema.ts') return null;
      const text = getOrThrow(await fs.readTextFile(filePath, BACKGROUND_CONTEXT));
      const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest);
      if (
        ts
          .transpileModule(text, {
            fileName: filePath,
            reportDiagnostics: true,
            compilerOptions: { target: ts.ScriptTarget.ESNext },
          })
          .diagnostics?.some((d) => d.category === ts.DiagnosticCategory.Error)
      )
        return 'Fix TypeScript syntax in envSchema.ts.';
      const declarations = source.statements
        .filter(ts.isVariableStatement)
        .filter((s) => s.modifiers?.some((m) => m.kind === ts.SyntaxKind.ExportKeyword))
        .flatMap((s) => [...s.declarationList.declarations])
        .filter((d) => d.name.getText(source) === 'ConfigSchema');
      const schema = declarations[0]?.initializer;
      const shape =
        schema &&
        ts.isCallExpression(schema) &&
        schema.expression.getText(source) === 'Schema.Struct' &&
        schema.arguments.length === 1
          ? schema.arguments[0]
          : undefined;
      if (declarations.length !== 1 || !shape || !ts.isObjectLiteralExpression(shape))
        return 'Export one ConfigSchema = Schema.Struct({ ... }) with literal fields.';
      const keys = new Set<string>();
      for (const field of shape.properties) {
        if (!ts.isPropertyAssignment(field) || !(ts.isStringLiteral(field.name) || ts.isIdentifier(field.name)))
          return 'Use static environment field names without spreads.';
        const key = field.name.text;
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || keys.has(key))
          return 'Invalid or duplicate environment field: ' + key;
        keys.add(key);
        if (!scalar(field.initializer, source))
          return 'Use a scalar Effect Schema field or literal string enum for ' + key + '.';
      }
      return null;
    },
  };
}
