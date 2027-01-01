import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import ts from 'typescript';

import type { RuleDefinition } from '../../types/vibeLint';

const TYPESCRIPT_FILE = /\.[cm]?tsx?$/;

/** Lines holding an explicit `any` type. Strings, comments and names such as `expect.any` are not type syntax. */
function explicitAnyLines(filePath: string, source: string): number[] {
  const sourceFile = ts.createSourceFile(filePath, source, ts.ScriptTarget.Latest);
  const lines = new Set<number>();
  const visit = (node: ts.Node): void => {
    if (node.kind === ts.SyntaxKind.AnyKeyword)
      lines.add(sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + 1);
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return [...lines];
}

/** Decided from the syntax tree, so the review model is never asked about it. */
export function createNoAnyType(fs: FileSystem): RuleDefinition {
  return {
    preflight: true,
    rule: 'Never use the explicit TypeScript `any` type. Use `unknown`, generics, or proper narrowing instead.',
    rationale:
      '`any` disables type checking entirely, propagating unsafety to every consumer. `unknown` forces explicit narrowing and keeps the type system sound.',
    passExamples: [
      `function parse(input: unknown): Config { /* narrowing logic */ }`,
      `const items: Array<string> = [];`,
      `expect(result).toEqual(expect.any(Number));`,
    ],
    failExamples: [
      `function parse(input: any): Config {}`,
      `const data: any = fetchData();`,
      `expect(result as any).toEqual(expect.any(Number));`,
    ],
    async check(filePath) {
      if (!TYPESCRIPT_FILE.test(filePath) || !getOrThrow(await fs.exists(filePath, BACKGROUND_CONTEXT))) return null;
      const lines = explicitAnyLines(filePath, getOrThrow(await fs.readTextFile(filePath, BACKGROUND_CONTEXT)));
      if (lines.length === 0) return null;
      return `Explicit \`any\` type on line ${lines.join(', ')}. Use \`unknown\`, generics, or proper narrowing instead.`;
    },
  };
}

export const preferStrictTypes: RuleDefinition = {
  rule: 'Use TypeScript strict mode with full type coverage , avoid implicit any',
  rationale:
    'Strict mode catches null/undefined errors at compile time and enforces explicit type annotations where inference falls short.',
  passExamples: [
    `const count: number = items.length;`,
    `function greet(name: string): string { return \`Hello \${name}\`; }`,
  ],
  failExamples: [`function greet(name) { return \`Hello \${name}\`; }`],
};
