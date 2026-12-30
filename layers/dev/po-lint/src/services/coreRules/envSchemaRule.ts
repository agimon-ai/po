import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import ts from 'typescript';

import type { RuleDefinition } from '../../types/vibeLint';

// Inspect the literal shape without importing or executing workspace modules.
function scalar(value: ts.Expression, source: ts.SourceFile): boolean {
  if (!ts.isCallExpression(value)) return false;
  const call = value.expression;
  if (!ts.isPropertyAccessExpression(call)) return false;
  const [arg] = value.arguments;
  if (
    arg &&
    value.arguments.length === 1 &&
    ((call.name.text === 'meta' && ts.isObjectLiteralExpression(arg)) ||
      (call.name.text === 'min' && ts.isNumericLiteral(arg)))
  )
    return scalar(call.expression, source);
  if (call.name.text === 'optional' && !value.arguments.length) return scalar(call.expression, source);
  if (call.expression.getText(source) !== 'z') return false;
  if (['string', 'number', 'boolean'].includes(call.name.text)) return !value.arguments.length;
  const choices = value.arguments[0];
  return (
    call.name.text === 'enum' &&
    value.arguments.length === 1 &&
    !!choices &&
    ts.isArrayLiteralExpression(choices) &&
    choices.elements.length > 0 &&
    choices.elements.every(ts.isStringLiteral)
  );
}

export function createEnvSchemaRule(fs: FileSystem): RuleDefinition {
  return {
    preflight: true,
    rule: 'Export ConfigSchema as a static z.object of environment fields.',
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
        schema.expression.getText(source) === 'z.object' &&
        schema.arguments.length === 1
          ? schema.arguments[0]
          : undefined;
      if (declarations.length !== 1 || !shape || !ts.isObjectLiteralExpression(shape))
        return 'Export one ConfigSchema = z.object({ ... }) with literal fields.';
      const keys = new Set<string>();
      for (const field of shape.properties) {
        if (!ts.isPropertyAssignment(field) || !(ts.isStringLiteral(field.name) || ts.isIdentifier(field.name)))
          return 'Use static environment field names without spreads.';
        const key = field.name.text;
        if (!/^[A-Za-z_][A-Za-z0-9_]*$/.test(key) || keys.has(key))
          return 'Invalid or duplicate environment field: ' + key;
        keys.add(key);
        if (!scalar(field.initializer, source)) return 'Use a scalar Zod field or literal string enum for ' + key + '.';
      }
      return null;
    },
  };
}
