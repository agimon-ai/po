import type { RuleDefinition } from '../../types/vibeLint';

export const noAnyType: RuleDefinition = {
  rule: 'Never use the explicit TypeScript `any` type. Use `unknown`, generics, or proper narrowing instead. Cite the offending type syntax, not a method name such as `expect.any`, a string, or a comment.',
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
};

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
