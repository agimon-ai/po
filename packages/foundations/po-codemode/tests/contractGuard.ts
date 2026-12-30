import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

import type { PoCodemodeNamespace, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import type { Checker, Type } from 'typescript/unstable/sync';

// Keep TS 7 external: its native executable is resolved relative to its own package.json.
const { API, SignatureKind, TypeFlags }: typeof import('typescript/unstable/sync') = createRequire(import.meta.url)(
  'typescript/unstable/sync',
);

export interface CodemodeContractOptions {
  /** Supply the matching declarations and binding for each variant or access projection. */
  namespace: Pick<PoCodemodeNamespace, 'name' | 'declarations' | 'bind'>;
  run: PoCodemodeRun;
  /** Safe replacements for bound getters, keyed by relative dotted path. */
  accessorFixtures?: Readonly<Record<string, unknown>>;
  /** Consumer TypeScript, compiled but never executed. */
  examples?: string;
  /** Relative dotted member; $ denotes the return, [] array elements, .* dictionary values. */
  exceptions?: readonly { member: string; fieldPath: string; reason: string }[];
  /** Detached JSON results. Optional TypeScript arguments select a particular overload. */
  fixtures?: readonly { member: string; result: unknown; args?: string }[];
}

function boundPaths(value: unknown, unused: Map<string, unknown>, path = '', ancestors = new Set<unknown>()): string[] {
  if (typeof value === 'function') return [path];
  if (!value || typeof value !== 'object' || ancestors.has(value)) return [];
  const seen = new Set(ancestors).add(value);
  return Object.entries(Object.getOwnPropertyDescriptors(value)).flatMap(([key, descriptor]) => {
    const child = path ? path + '.' + key : key;
    if ('value' in descriptor) return boundPaths(descriptor.value, unused, child, seen);
    if (!unused.has(child)) throw new Error('Missing accessor fixture: ' + child);
    const fixture = unused.get(child);
    unused.delete(child);
    return boundPaths(fixture, unused, child, seen);
  });
}

function inspectContract(checker: Checker, root: Type) {
  const members = new Set<string>();
  const opaque = new Set<string>();
  const ancestors = new Set<number>();
  function visit(type: Type, member: string, field?: string, owner?: Type): void {
    if (ancestors.has(type.id)) return;
    ancestors.add(type.id);
    try {
      if (type.isUnionType() || type.isIntersectionType()) {
        for (const branch of type.getTypes()) visit(branch, member, field);
        return;
      }
      if (field && type.flags & (TypeFlags.Unknown | TypeFlags.Any | TypeFlags.NonPrimitive)) {
        opaque.add(member + ':' + field);
        return;
      }
      if (!type.isObjectType()) return;
      if (field && type.isTypeReference()) {
        const promise = type.getSymbol()?.name === 'Promise';
        if (promise || checker.isArrayType(type) || type.getTarget().isTupleType()) {
          for (const arg of checker.getTypeArguments(type)) visit(arg, member, promise ? field : field + '[]');
          return;
        }
      }
      const calls = checker.getSignaturesOfType(type, SignatureKind.Call);
      for (const call of calls) {
        if (!field) members.add(member);
        const result = checker.getReturnTypeOfSignature(call);
        if (!result) throw new Error('Cannot resolve return of ' + member);
        // Only compare generic targets for fluent methods like Schema<T>.array(): Schema<T[]>.
        if (owner?.isTypeReference() && result.isTypeReference() && owner.getTarget().id === result.getTarget().id)
          continue;
        visit(result, member, field ?? '$');
      }
      if (field) {
        for (const index of checker.getIndexInfosOfType(type)) visit(index.valueType, member, field + '.*');
      }
      for (const property of checker.getPropertiesOfType(type)) {
        const child = checker.getTypeOfSymbol(property);
        if (!child) throw new Error('Cannot resolve ' + property.name);
        if (field) visit(child, member, field + '.' + property.name, type);
        else visit(child, member ? member + '.' + property.name : property.name);
      }
    } finally {
      ancestors.delete(type.id);
    }
  }
  visit(root, '');
  return { members, opaque };
}

/** Check one real factory/run pair without invoking any bound member. */
export function assertCodemodeContract({
  namespace,
  run,
  accessorFixtures = {},
  examples = '',
  exceptions = [],
  fixtures = [],
}: CodemodeContractOptions): void {
  const directory = mkdtempSync(join(tmpdir(), 'po-contract-'));
  const api = new API();
  try {
    const file = join(directory, 'contract.ts');
    const config = join(directory, 'tsconfig.json');
    const checks = fixtures.map(({ member, result, args }, i) => {
      const target = namespace.name + '.' + member;
      const type = args === undefined ? 'ReturnType<typeof ' + target + '>' : 'typeof sample' + i;
      const sample = args === undefined ? '' : 'const sample' + i + ' = ' + target + '(' + args + ');';
      return sample + 'const result' + i + ': Awaited<' + type + '> = ' + JSON.stringify(result) + ';';
    });
    writeFileSync(file, ['export {};', namespace.name + ';', namespace.declarations, examples, ...checks].join('\n'));
    writeFileSync(
      config,
      JSON.stringify({
        compilerOptions: {
          strict: true,
          noEmit: true,
          types: [],
          target: 'ES2023',
          module: 'ESNext',
          lib: ['ES2023', 'DOM'],
        },
        files: ['contract.ts'],
      }),
    );
    const project = api.updateSnapshot({ openProjects: [config] }).getProjects()[0];
    if (!project) throw new Error('Missing contract project');
    const { program, checker } = project;
    const diagnostics = [
      ...program.getConfigFileParsingDiagnostics(),
      ...program.getGlobalDiagnostics(),
      ...program.getSyntacticDiagnostics(file),
      ...program.getSemanticDiagnostics(file),
    ];
    if (diagnostics.length)
      throw new Error(namespace.name + ': ' + diagnostics.map((d) => 'TS' + d.code + ': ' + d.text).join('\n'));
    const root = checker.getTypeAtPosition(file, 'export {};\n'.length);
    if (!root) throw new Error('Cannot resolve ' + namespace.name);
    const { members, opaque } = inspectContract(checker, root);
    const unused = new Map(Object.entries(accessorFixtures));
    const bound = new Set(boundPaths(namespace.bind(run), unused));
    if (unused.size) throw new Error('Unused accessor fixture: ' + [...unused.keys()].join(', '));
    const missing = [...members].filter((path) => !bound.has(path));
    const extra = [...bound].filter((path) => !members.has(path));
    if (missing.length || extra.length)
      throw new Error(
        namespace.name + ' missing bindings: ' + missing.join(', ') + '; undeclared bindings: ' + extra.join(', '),
      );
    for (const { member, fieldPath, reason } of exceptions) {
      const key = member + ':' + fieldPath;
      if (!reason.trim()) throw new Error('Missing reason: ' + key);
      if (!opaque.delete(key)) throw new Error('Unused exception: ' + key);
    }
    if (opaque.size) throw new Error(namespace.name + ' opaque returns: ' + [...opaque].join(', '));
  } finally {
    api.close();
    rmSync(directory, { recursive: true, force: true });
  }
}
