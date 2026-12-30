// sync: preflight checks read the current file synchronously.
import fs from 'node:fs';
import { isBuiltin } from 'node:module';
import path from 'node:path';

import type { SyncRuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { moduleReference } from '../moduleReference';

// Existing implementations may migrate in place, but cannot be copied into another adapter.
const legacyOwners = new Map([
  ['PoServerScopeTree', 'serverScopeTree'],
  ['PoServerScopeBindings', 'serverScopeBindings'],
  ['makeGenerationGate', 'generationGate'],
  ['PoProbationTracker', 'serverScopeProbation'],
]);
const engine =
  /^(?:make|create)?(?:po|server)?(?:di)?(?:scopeBindings|scopeTree|generationGate|graphPlanner|probation(?:Tracker)?|publicationOwner|publicationCoordinator|readinessRegistry|readinessCoordinator|transactionCoordinator|layerEngine|(?:scope|generation|graph|probation|readiness|publication|transaction|layer|lease)Engine)$/i;
const UNSTABLE_DI_PRIMITIVES = new Set(['LayerMap', 'LayerRef', 'PartitionedSemaphore']);
const UNSTABLE_CORE_PRIMITIVES = new Set(['LayerMap', 'LayerRef']);

function unstableEffectPrimitive(node: ts.Node, banned: ReadonlySet<string>): string | undefined {
  if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
    const spec = node.moduleSpecifier.text;
    const subpath = spec.match(/^effect\/(?:unstable\/)?([^/]+)$/u)?.[1];
    if (subpath && banned.has(subpath)) return subpath;
    if (spec === 'effect' && node.importClause?.namedBindings && ts.isNamedImports(node.importClause.namedBindings)) {
      for (const element of node.importClause.namedBindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (banned.has(imported)) return imported;
      }
    }
  }
  const ref = moduleReference(node);
  if (ref && ts.isStringLiteralLike(ref)) {
    const subpath = ref.text.match(/^effect\/(?:unstable\/)?([^/]+)$/u)?.[1];
    if (subpath && banned.has(subpath)) return subpath;
  }
  return undefined;
}

export const coreDiBoundary: SyncRuleDefinition = {
  preflight: true,
  rule: 'Keep po-di portable and DI engines out of po-core adapters',
  rationale:
    'Scope, generation, graph, readiness, publication and probation engines belong in the portable po-di leaf using stable Effect primitives.',
  check(filePath, configRoot) {
    const pkg = path.basename(configRoot);
    const relative = path.relative(configRoot, filePath).replaceAll(path.sep, '/');
    if ((pkg !== 'po-di' && pkg !== 'po-core') || !/^src\/.*\.[cm]?[jt]sx?$/.test(relative) || !fs.existsSync(filePath))
      return null;
    const source = ts.createSourceFile(filePath, fs.readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest);
    const unstableBanned = pkg === 'po-di' ? UNSTABLE_DI_PRIMITIVES : UNSTABLE_CORE_PRIMITIVES;
    const visit = (node: ts.Node): string | undefined => {
      const unstable = unstableEffectPrimitive(node, unstableBanned);
      if (unstable) {
        return (
          'Unstable Effect primitive ' +
          unstable +
          ' is not allowed in ' +
          pkg +
          '; use stable Effect.tx/TxRef/TxHashMap, Semaphore, RcRef/RcMap, and Layer.makeMemoMap via @agimon-ai/po-di (see skill help-how-to-create-plugin)'
        );
      }
      if (pkg === 'po-di') {
        const ref = moduleReference(node);
        if (ref && ts.isStringLiteralLike(ref)) {
          const spec = ref.text;
          const target = spec.startsWith('.') ? path.resolve(path.dirname(filePath), spec) : spec;
          if (
            spec.startsWith('node:') ||
            isBuiltin(spec) ||
            /(?:^|\/)po-core(?:\/|$)/.test(target.replaceAll(path.sep, '/'))
          )
            return (
              'po-di cannot import ' + spec + '; inject host capabilities instead (see skill help-how-to-create-plugin)'
            );
        }
      } else if (
        (ts.isClassDeclaration(node) || ts.isFunctionDeclaration(node) || ts.isVariableDeclaration(node)) &&
        node.name &&
        ts.isIdentifier(node.name)
      ) {
        const name = node.name.text;
        const owner = legacyOwners.get(name);
        if (owner ? relative !== 'src/server/' + owner + '.ts' : engine.test(name))
          return 'Duplicate DI engine ' + name + '; use @agimon-ai/po-di instead (see skill help-how-to-create-plugin)';
      }
      return ts.forEachChild(node, visit);
    };
    return visit(source) ?? null;
  },
};
