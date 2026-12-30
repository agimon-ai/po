// sync: preflight checks inspect the routed source and its local composition synchronously.
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SyncRuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { readSource } from './edgePortable.js';
import { projectPath } from './manifestEntries.js';
import { importedBinding, resolveRelativeModule } from './webPluginTools.js';

const workspace = 'src/extensions/workspaces/(backend)/';
const session = 'src/extensions/workspaces/sessions/(backend)/';
const contextName = /^(?:sessionContext|sessionCtx|currentSession|activeSession|PO_SESSION_CONTEXT_CONTRACT)$/u;
const contextType = /\b(?:Po)?(?:Server)?Session(?:Plugin|Host|Extension)?Context\b/u;

// Follow the public contract into the schema so differently named tags with the same wire ID collide.
function serviceId(value: ts.Expression, root: string, depth = 0): string | undefined {
  if (ts.isStringLiteralLike(value)) return value.text;
  if (ts.isCallExpression(value) && value.arguments[0]) {
    const factory = ts.isCallExpression(value.expression) ? value.expression.expression : value.expression;
    if (/^define(?:Lazy)?ServiceContract$/u.test(factory.getText()))
      return serviceId(value.arguments[0], root, depth + 1);
  }
  if (!ts.isIdentifier(value) || depth > 4) return undefined;
  const source = value.getSourceFile();
  const binding = importedBinding(value, source, source.fileName, root);
  const local = binding && binding !== 'bare' ? binding : undefined;
  const name = local?.exportedName ?? value.text;
  for (const statement of (local?.moduleSource ?? source).statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const decl of statement.declarationList.declarations)
      if (decl.name.getText() === name && decl.initializer) return serviceId(decl.initializer, root, depth + 1) ?? name;
  }
  return name;
}

function publications(source: ts.SourceFile, root: string): Set<string> {
  const ids = new Set<string>();
  function visit(node: ts.Node) {
    if (
      ts.isCallExpression(node) &&
      /^define(?:Lazy)?ServiceContract$/u.test(node.expression.getText()) &&
      node.arguments[0]
    ) {
      const id = serviceId(node.arguments[0], root);
      if (id) ids.add(id);
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return ids;
}

function shadow(source: ts.SourceFile, root: string, other: string) {
  const ids = publications(source, root);
  const folder = path.join(root, other, 'contract');
  if (!ids.size || !fs.existsSync(folder)) return null;
  for (const file of fs.readdirSync(folder)) {
    if (!file.endsWith('.ts')) continue;
    const peer = readSource(path.join(folder, file));
    if (!peer) continue;
    for (const id of publications(peer, root))
      if (ids.has(id))
        return (
          'Public workspace/session shadow: ' +
          id +
          '. Give the workspace engine and session projection distinct service IDs.'
        );
  }
  return null;
}
// A factory callback closing over a context is as long-lived as a direct argument.
function capturesContext(arg: ts.Expression): boolean {
  if (contextName.test(arg.getText())) return true;
  if (ts.isObjectLiteralExpression(arg))
    return arg.properties.some(
      (p) =>
        contextName.test(p.name?.getText() ?? '') || (ts.isPropertyAssignment(p) && capturesContext(p.initializer)),
    );
  if (ts.isArrowFunction(arg) || ts.isFunctionExpression(arg)) {
    const params = new Set(arg.parameters.map((p) => p.name.getText()));
    function references(node: ts.Node): boolean {
      if (ts.isIdentifier(node))
        return (
          contextName.test(node.text) &&
          !params.has(node.text) &&
          !(ts.isPropertyAccessExpression(node.parent) && node.parent.name === node)
        );
      if (ts.isFunctionLike(node)) return false;
      return ts.forEachChild(node, referencesChild) ?? false;
    }
    function referencesChild(node: ts.Node) {
      return references(node) || undefined;
    }
    return references(arg.body);
  }
  return false;
}

function inspect(source: ts.SourceFile, review: boolean) {
  const found = new Set<string>();
  function visit(node: ts.Node) {
    if (!review) {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isVariableStatement(node.parent.parent) &&
        ts.isSourceFile(node.parent.parent.parent) &&
        /^(?:current|active)Session(?:Context|Id)?$/u.test(node.name.getText())
      )
        found.add('Remove module-level current-session state');
      if (ts.isYieldExpression(node) && node.expression && contextName.test(node.expression.getText()))
        found.add('Do not yield session context in a workspace factory');
      if (
        ts.isCallExpression(node) &&
        /^(?:create|make|defineService|build)/u.test(node.expression.getText()) &&
        node.arguments.some(capturesContext)
      )
        found.add('Do not capture session context in a workspace factory');
    }
    if (ts.isParameter(node) && node.type) {
      const type = node.type.getText();
      const factory = ts.isFunctionDeclaration(node.parent)
        ? node.parent.name
        : ts.isVariableDeclaration(node.parent.parent)
          ? node.parent.parent.name
          : undefined;
      if (!review && factory && /^(?:create|make|build)/u.test(factory.getText()) && contextType.test(type))
        found.add('Do not capture session context in a workspace factory');
      if (
        review &&
        (contextType.test(type) ||
          /^(?:Po)?(?:SessionBag|SessionServices|SessionDependencies|SessionRuntime)$/u.test(type))
      )
        found.add('Replace wide session-bag parameters with narrow per-call capabilities');
    }
    if (review && ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
      const method = node.expression.name.text;
      if (
        ['set', 'get', 'has', 'delete'].includes(method) &&
        /(?:^|\.)sessionId$/u.test(node.arguments[0]?.getText() ?? '')
      )
        found.add('Key workspace maps by incarnation and generation, not sessionId');
      if (['attach', 'attachSession', 'bindSession', 'bind'].includes(method) && ts.isExpressionStatement(node.parent))
        found.add('Own the attachment release handle in the generation scope');
    }
    ts.forEachChild(node, visit);
  }
  visit(source);
  return [...found].join('; ') || null;
}

function check(file: string, root: string, review: boolean) {
  const relative = projectPath(file, root);
  if (!relative || !relative.endsWith('.ts') || (!relative.startsWith(workspace) && !relative.startsWith(session)))
    return null;
  const source = readSource(file);
  if (!source) return null;
  if (relative.includes('/contract/'))
    return review ? null : shadow(source, root, relative.startsWith(workspace) ? session : workspace);
  if (!relative.startsWith(workspace)) return null;
  const result = inspect(source, review);
  if (result || !relative.includes('/root.server')) return result;
  for (const statement of source.statements) {
    if (
      !ts.isImportDeclaration(statement) ||
      statement.importClause?.isTypeOnly ||
      !ts.isStringLiteral(statement.moduleSpecifier)
    )
      continue;
    const spec = statement.moduleSpecifier.text;
    if (!spec.startsWith('.') || !spec.includes('/services/')) continue;
    const target = resolveRelativeModule(file, spec);
    if (!target || !projectPath(target, root)?.startsWith('src/services/')) continue;
    const service = readSource(target);
    if (!service) continue;
    const issue = inspect(service, review);
    if (issue) return projectPath(target, root) + ': ' + issue;
  }
  return null;
}
export const workspaceInvocation: SyncRuleDefinition = {
  preflight: true,
  rule: 'Keep workspace services independent of session context and public session IDs',
  rationale:
    'A shared factory outlives individual sessions. Pass invocation capabilities per call and publish distinct contracts.',
  check: (file, root) => check(file, root, false),
};
export const workspaceInvocationReview: SyncRuleDefinition = {
  preflight: true,
  rule: 'Review workspace session maps, broad inputs and unowned attachments',
  rationale: 'A reopened session can reuse its ID but must not inherit earlier authority or resources.',
  check: (file, root) => check(file, root, true),
};
