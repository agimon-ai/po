// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as path from 'node:path';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { formatBuiltinGuidance } from './builtinGuidance.js';
import { runtimeLocation, inventory, isNodeVariant, readSource, runtimeModuleSpecifiers } from './edgePortable.js';

const CORE_SEGMENT = '/packages/core/';
const HOST_PACKAGE = /^@agimon-ai\/po-host-/u;
const UNSTABLE_DI_PRIMITIVES = new Set(['LayerMap', 'LayerRef', 'PartitionedSemaphore']);
const UNSTABLE_CORE_PRIMITIVES = new Set(['LayerMap', 'LayerRef']);

function unstablePrimitiveName(node: ts.Node, banned: ReadonlySet<string>): string | undefined {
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
  return undefined;
}

function violations(source: ts.SourceFile, relative: string): Set<string> {
  const found = new Set<string>();
  const banned = relative.startsWith('po-di/') ? UNSTABLE_DI_PRIMITIVES : UNSTABLE_CORE_PRIMITIVES;
  for (const specifier of runtimeModuleSpecifiers(source)) {
    if (HOST_PACKAGE.test(specifier)) found.add("'" + specifier + "'");
    const subpath = specifier.match(/^effect\/(?:unstable\/)?([^/]+)$/u)?.[1];
    if (subpath && banned.has(subpath)) found.add('unstable Effect primitive ' + subpath);
  }
  for (const statement of source.statements) {
    const unstable = unstablePrimitiveName(statement, banned);
    if (unstable) found.add('unstable Effect primitive ' + unstable);
  }
  return found;
}

export const coreDiBoundary: RuleDefinition = {
  preflight: true,
  rule: 'Core packages reach Node and host drivers only through injected capabilities, never by importing them or reading ambient process state',
  rationale:
    'Core runs on every host, including the Cloudflare edge. Node drivers live in @agimon-ai/po-host-node and arrive through Effect contracts or injected capabilities.',
  check(filePath) {
    const normalized = path.resolve(filePath).split(path.sep).join('/');
    const index = normalized.lastIndexOf(CORE_SEGMENT);
    if (index === -1) return null;
    const root = normalized.slice(0, normalized.indexOf('/', index + CORE_SEGMENT.length));
    if (path.basename(root) === 'po-build') return null;
    const location = runtimeLocation(filePath, root);
    if (!location?.coreKey) return null;
    const source = readSource(filePath);
    if (!source) return null;
    const { coreKey: relative } = location;
    const problems = violations(source, relative);
    if (!isNodeVariant(filePath, root)) {
      const { globals, builtins } = inventory(source, location);
      for (const name of globals) problems.add(name);
      for (const name of builtins) problems.add("'" + name + "'");
    }
    const found = [...problems].sort();
    return found.length
      ? `Core source uses ${found.join(', ')}. Take the capability from an Effect contract or an injected parameter bound by @agimon-ai/po-host-node, and use stable Effect primitives (Effect.tx/TxRef/TxHashMap, Semaphore, RcRef/RcMap, Layer.makeMemoMap) (see skill help-how-to-create-plugin; ${formatBuiltinGuidance(found)}).`
      : null;
  },
};
