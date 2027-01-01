// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { resolveRelativeModule } from './webPluginTools.js';
/**
 * Modules whose values start a browser, a dev server, an exporter pipeline or a
 * file watcher. `true` covers every value export; a list names the heavy ones.
 */
const HEAVY_MODULES: ReadonlyMap<string, true | readonly string[]> = new Map<string, true | readonly string[]>([
  ['playwright', true],
  ['playwright-core', true],
  ['vite', ['createServer']],
  ['chokidar', true],
  ['@agimon-ai/po-logsink/telemetry/node', ['createNodeTelemetry']],
  ['@agimon-ai/po-style-system-tooling', ['createStoryBrowser', 'createWarmStoryRenderer']],
]);

function isSessionBackendSource(filePath: string): boolean {
  const normalized = filePath.split(path.sep).join('/');
  return (
    /\.(?:ts|tsx|mts|cts)$/u.test(normalized) &&
    normalized.includes('/src/extensions/') &&
    normalized.includes('/sessions/') &&
    normalized.includes('/(backend)/')
  );
}

/** Local names bound to heavy values, from value imports only. */
function heavyBindings(source: ts.SourceFile): Set<string> {
  const names = new Set<string>();
  for (const statement of source.statements) {
    if (!ts.isImportDeclaration(statement) || !ts.isStringLiteral(statement.moduleSpecifier)) continue;
    const heavy = HEAVY_MODULES.get(statement.moduleSpecifier.text);
    const clause = statement.importClause;
    if (!heavy || !clause || clause.isTypeOnly) continue;
    if (heavy === true && clause.name) names.add(clause.name.text);
    const bindings = clause.namedBindings;
    if (bindings && ts.isNamespaceImport(bindings) && heavy === true) names.add(bindings.name.text);
    if (bindings && ts.isNamedImports(bindings)) {
      for (const element of bindings.elements) {
        const imported = (element.propertyName ?? element.name).text;
        if (!element.isTypeOnly && (heavy === true || heavy.includes(imported))) names.add(element.name.text);
      }
    }
  }
  return names;
}

/** The identifier a call or construction starts from: `launch` in `chromium.launch()` resolves to `chromium`. */
function rootIdentifier(expression: ts.Expression): string | undefined {
  let current = expression;
  while (ts.isPropertyAccessExpression(current)) current = current.expression;
  return ts.isIdentifier(current) ? current.text : undefined;
}

function isResourcesAcquire(node: ts.Node): boolean {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false;
  const callee = node.expression;
  return callee.name.text === 'acquire' && /(?:^|\.)resources$/u.test(callee.expression.getText());
}

function insideAcquire(node: ts.Node): boolean {
  for (let current = node.parent; current; current = current.parent) if (isResourcesAcquire(current)) return true;
  return false;
}

export const sharedSessionServices: RuleDefinition = {
  preflight: true,
  rule: 'A session backend creates browsers, dev servers, exporters and watchers only inside resources.acquire',
  rationale:
    'One server process runs many sessions. A heavy dependency created per session multiplies its memory, sockets and file handles by the session count. resources.acquire shares one instance per key across sessions and disposes it when the last session releases it.',
  check(filePath, configRoot) {
    if (!isSessionBackendSource(filePath)) return null;
    let text: string;
    try {
      text = fs.readFileSync(filePath, 'utf8');
    } catch {
      return null;
    }
    const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
    const sources = [source];
    if (/root\.server(?:\.edge)?\.ts$/u.test(filePath)) {
      for (const statement of source.statements) {
        if (
          !ts.isImportDeclaration(statement) ||
          statement.importClause?.isTypeOnly ||
          !ts.isStringLiteral(statement.moduleSpecifier)
        )
          continue;
        const specifier = statement.moduleSpecifier.text;
        if (!specifier.startsWith('.') || !specifier.includes('/services/')) continue;
        const file = resolveRelativeModule(filePath, specifier);
        if (file?.startsWith(path.resolve(configRoot, 'src/services') + path.sep))
          sources.push(ts.createSourceFile(file, fs.readFileSync(file, 'utf8'), ts.ScriptTarget.Latest, true));
      }
    }
    const unshared: string[] = [];
    for (const module of sources) {
      const heavy = heavyBindings(module);
      if (heavy.size === 0) continue;
      const visit = (node: ts.Node): void => {
        if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
          const name = rootIdentifier(node.expression);
          if (name && heavy.has(name) && !insideAcquire(node)) {
            const { line } = module.getLineAndCharacterOfPosition(node.getStart());
            const prefix = module === source ? '' : path.relative(configRoot, module.fileName) + ': ';
            unshared.push(prefix + node.expression.getText() + ' (line ' + (line + 1) + ')');
          }
        }
        ts.forEachChild(node, visit);
      };
      visit(module);
    }
    return unshared.length === 0
      ? null
      : `Create ${unshared.join(', ')} inside resources.acquire(key, create, dispose) so sessions share one instance and the last release frees it.`;
  },
};

export const noModuleMutableState: RuleDefinition = {
  preflight: true,
  rule: 'Keep mutable backend state inside its owning generation',
  rationale: 'Module bindings can survive disposal or mix state from different sessions.',
  check(filePath) {
    const normalized = filePath.split(path.sep).join('/');
    const extension = normalized.indexOf('/src/extensions/');
    if (
      !(normalized.includes('/src/services/') || (extension >= 0 && normalized.includes('(backend)/', extension))) ||
      !filePath.endsWith('.ts') ||
      !fs.existsSync(filePath)
    )
      return null;
    const source = ts.createSourceFile(filePath, fs.readFileSync(filePath, 'utf8'), ts.ScriptTarget.Latest, true);
    for (const statement of source.statements) {
      if (!ts.isVariableStatement(statement)) continue;
      const list = statement.declarationList;
      for (const { name, initializer } of list.declarations) {
        if (
          !(list.flags & ts.NodeFlags.Const) ||
          (initializer &&
            ts.isNewExpression(initializer) &&
            ['Map', 'Set', 'WeakMap', 'WeakSet'].includes(initializer.expression.getText()))
        )
          return 'Move mutable module binding ' + name.getText() + ' into its owning root or service.';
      }
    }
    return null;
  },
};
