// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { importedBinding } from './webPluginTools.js';

/** Documented non-mode reconcilers: they react to selection for reasons other than mode gating. */
const WHEN_ALLOWLIST = [
  /packages\/foundations\/po-codemode\/src\/services\/filesNamespace\//u,
  /packages\/modes\/po-computer-use\/src\/services\/computerUseServer\//u,
];
const ALLOW_COMMENT = /po-lint-allow codemode-namespace-when/u;
const SOURCE_FILE = /\.[cm]?tsx?$/u;
const IGNORED = /\/(?:tests?|dist|node_modules)\/|\.(?:test|d)\.[cm]?tsx?$/u;

function readCandidate(filePath: string): ts.SourceFile | null {
  if (!SOURCE_FILE.test(filePath) || IGNORED.test(filePath) || !fs.existsSync(filePath)) return null;
  const text = fs.readFileSync(filePath, 'utf8');
  if (!/codemode/iu.test(text) || !text.includes('.register(')) return null;
  return ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
}

function memberCall(node: ts.Node, names: readonly string[]): ts.PropertyAccessExpression | null {
  if (!ts.isCallExpression(node)) return null;
  const callee = node.expression;
  if (!ts.isPropertyAccessExpression(callee) || !names.includes(callee.name.text)) return null;
  return callee;
}

function isCodemodeReceiver(expression: ts.Expression): boolean {
  return /codemode/iu.test(expression.getText());
}

function isCodemodeRegister(node: ts.Node): node is ts.CallExpression {
  const callee = memberCall(node, ['register']);
  return !!callee && isCodemodeReceiver(callee.expression);
}

function wrapsRegistration(callback: ts.Node): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    const callee = memberCall(node, ['register', 'dispose']);
    if (callee && (isCodemodeReceiver(callee.expression) || isCodemodeRegister(node))) found = true;
    else if (callee?.name.text === 'dispose' && /registration/iu.test(callee.expression.getText())) found = true;
    else ts.forEachChild(node, visit);
  };
  visit(callback);
  return found;
}

export const codemodeNamespaceWhen: RuleDefinition = {
  preflight: true,
  rule: 'Mode-gated code mode namespaces declare when instead of registering inside a subscribeSelection callback',
  rationale:
    'The codemode registry hides a namespace and revokes its bound members when its when condition stops matching, and bumps an activation generation on OFF->ON. A hand-written subscribeSelection loop that registers and disposes races in-flight exec runs and duplicates that lifecycle.',
  check(filePath) {
    if (WHEN_ALLOWLIST.some((pattern) => pattern.test(filePath))) return null;
    const source = readCandidate(filePath);
    if (!source || !source.text.includes('subscribeSelection') || ALLOW_COMMENT.test(source.text)) return null;
    const lines: number[] = [];
    const visit = (node: ts.Node): void => {
      const callee = memberCall(node, ['subscribeSelection']);
      if (callee && ts.isCallExpression(node) && node.arguments.some((argument) => wrapsRegistration(argument)))
        lines.push(source.getLineAndCharacterOfPosition(node.getStart()).line + 1);
      ts.forEachChild(node, visit);
    };
    visit(source);
    return lines.length
      ? `subscribeSelection wraps codemode.register/dispose at line ${lines.join(', ')}. Register once and declare when (for example PO_PLAN_WHEN from @agimon-ai/po-core headless) on the namespace. A non-mode reconciler may add a "po-lint-allow codemode-namespace-when: <reason>" comment.`
      : null;
  },
};

const VALID_CALLERS = new Set(['any', 'main', 'fork-readonly']);
const VALID_CHILD_SCOPES = new Set(['honors-run-child', 'session-only']);

function unwrapExpression(expression: ts.Expression): ts.Expression {
  let current = expression;
  for (;;) {
    if (
      ts.isParenthesizedExpression(current) ||
      ts.isAsExpression(current) ||
      ts.isSatisfiesExpression(current) ||
      ts.isNonNullExpression(current)
    ) {
      current = current.expression;
      continue;
    }
    if (
      ts.isCallExpression(current) &&
      ts.isPropertyAccessExpression(current.expression) &&
      ts.isIdentifier(current.expression.expression) &&
      current.expression.expression.text === 'Object' &&
      current.expression.name.text === 'freeze' &&
      current.arguments.length === 1 &&
      current.arguments[0]
    ) {
      current = current.arguments[0];
      continue;
    }
    return current;
  }
}

function stringLiteralValue(expression: ts.Expression | undefined): string | null {
  if (!expression) return null;
  const unwrapped = unwrapExpression(expression);
  return ts.isStringLiteralLike(unwrapped) ? unwrapped.text : null;
}

function propertyValue(object: ts.ObjectLiteralExpression, key: string): ts.Expression | undefined {
  for (const property of object.properties) {
    if (ts.isPropertyAssignment(property) && ts.isIdentifier(property.name) && property.name.text === key) {
      return property.initializer;
    }
    if (ts.isShorthandPropertyAssignment(property) && property.name.text === key) {
      return property.name;
    }
  }
  return undefined;
}

function objectLiteralFor(
  expression: ts.Expression | undefined,
  source: ts.SourceFile,
): ts.ObjectLiteralExpression | null {
  if (!expression) return null;
  const unwrapped = unwrapExpression(expression);
  if (ts.isObjectLiteralExpression(unwrapped)) return unwrapped;
  if (!ts.isIdentifier(unwrapped)) return null;
  let found: ts.ObjectLiteralExpression | null = null;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.name.text === unwrapped.text &&
      node.initializer
    ) {
      const init = unwrapExpression(node.initializer);
      if (ts.isObjectLiteralExpression(init)) found = init;
    } else ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

interface ResolvedObject {
  readonly object: ts.ObjectLiteralExpression;
  readonly source: ts.SourceFile;
}

function resolveIdentifierObject(
  expression: ts.Expression | undefined,
  source: ts.SourceFile,
  root: string,
): ResolvedObject | null {
  if (!expression) return null;
  const unwrapped = unwrapExpression(expression);
  const local = objectLiteralFor(unwrapped, source);
  if (local) return { object: local, source };
  if (!ts.isIdentifier(unwrapped)) return null;
  const binding = importedBinding(unwrapped, source, source.fileName, root);
  if (!binding || binding === 'bare' || !binding.moduleSource) return null;
  for (const statement of binding.moduleSource.statements) {
    if (!ts.isVariableStatement(statement)) continue;
    for (const declaration of statement.declarationList.declarations) {
      if (
        ts.isIdentifier(declaration.name) &&
        declaration.name.text === binding.exportedName &&
        declaration.initializer
      ) {
        const init = unwrapExpression(declaration.initializer);
        if (ts.isObjectLiteralExpression(init)) return { object: init, source: binding.moduleSource };
      }
    }
  }
  return null;
}

function factoryResult(
  expression: ts.Expression | undefined,
  source: ts.SourceFile,
  root: string,
): ResolvedObject | null {
  if (!expression || !ts.isCallExpression(expression) || !ts.isIdentifier(expression.expression)) return null;
  const binding = importedBinding(expression.expression, source, source.fileName, root);
  if (!binding || binding === 'bare' || !binding.moduleSource) return null;
  for (const statement of binding.moduleSource.statements) {
    let body: ts.ConciseBody | undefined;
    if (ts.isFunctionDeclaration(statement) && statement.name?.text === binding.exportedName) body = statement.body;
    if (ts.isVariableStatement(statement)) {
      for (const declaration of statement.declarationList.declarations) {
        const init = declaration.initializer;
        if (
          declaration.name.getText() === binding.exportedName &&
          init &&
          (ts.isArrowFunction(init) || ts.isFunctionExpression(init))
        )
          body = init.body;
      }
    }
    if (!body) continue;
    const value = ts.isBlock(body) ? body.statements.find(ts.isReturnStatement)?.expression : body;
    const object = objectLiteralFor(value, binding.moduleSource);
    if (object) return { object, source: binding.moduleSource };
  }
  return null;
}

function validateAccessObject(accessObject: ts.ObjectLiteralExpression): string[] {
  const issues: string[] = [];

  if (accessObject.properties.some(ts.isSpreadAssignment)) {
    issues.push('un-allowlisted spread in access');
  }

  const callerExpr = propertyValue(accessObject, 'caller');
  const caller = stringLiteralValue(callerExpr);
  if (!caller || !VALID_CALLERS.has(caller)) {
    issues.push("missing or non-literal access.caller (expected 'any', 'main', or 'fork-readonly')");
  }

  const topChildScope = stringLiteralValue(propertyValue(accessObject, 'childScope'));
  const hasValidTopChildScope = topChildScope !== null && VALID_CHILD_SCOPES.has(topChildScope);

  if (caller === 'any' && !hasValidTopChildScope) {
    issues.push(
      "child-visible access (caller: 'any') requires literal childScope ('honors-run-child' or 'session-only')",
    );
  }

  const membersExpr = propertyValue(accessObject, 'members');
  if (membersExpr) {
    const membersObj = unwrapExpression(membersExpr);
    if (ts.isObjectLiteralExpression(membersObj)) {
      for (const memberProp of membersObj.properties) {
        if (!ts.isPropertyAssignment(memberProp)) continue;
        const memberObj = unwrapExpression(memberProp.initializer);
        if (!ts.isObjectLiteralExpression(memberObj)) continue;
        const memberCaller = stringLiteralValue(propertyValue(memberObj, 'caller'));
        if (memberCaller === 'any' && !hasValidTopChildScope) {
          const memberChildScope = stringLiteralValue(propertyValue(memberObj, 'childScope'));
          if (!memberChildScope || !VALID_CHILD_SCOPES.has(memberChildScope)) {
            issues.push(
              "child-visible member (caller: 'any') requires literal childScope ('honors-run-child' or 'session-only')",
            );
            break;
          }
        }
      }
    }
  }

  return issues;
}

export const codemodeNamespaceAccess: RuleDefinition = {
  preflight: true,
  rule: 'Code mode namespaces declare access with literal caller, childScope when child-visible, and no un-allowlisted spreads',
  rationale:
    'Without access a namespace defaults to main-caller only, is invisible to subagents, and carries no effect for Plan mode enforcement. Requiring a literal caller, explicit childScope when child-visible, and no un-allowlisted spreads keeps caller and effect policy statically auditable.',
  check(filePath, configRoot) {
    const source = readCandidate(filePath);
    if (!source) return null;
    const findings: string[] = [];
    const visit = (node: ts.Node): void => {
      if (isCodemodeRegister(node)) {
        const line = source.getLineAndCharacterOfPosition(node.getStart()).line + 1;
        const localObj = objectLiteralFor(node.arguments[1], source);
        const resolved = localObj ? { object: localObj, source } : factoryResult(node.arguments[1], source, configRoot);
        if (resolved) {
          const accessExpr = propertyValue(resolved.object, 'access');
          if (!accessExpr) {
            if (!resolved.object.properties.some(ts.isSpreadAssignment)) {
              findings.push(`codemode.register namespace without access at line ${line}`);
            }
          } else {
            const accessResolved = resolveIdentifierObject(accessExpr, resolved.source, configRoot);
            if (accessResolved) {
              const issues = validateAccessObject(accessResolved.object);
              if (issues.length > 0) {
                findings.push(`codemode.register invalid access at line ${line}: ${issues.join('; ')}`);
              }
            }
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(source);
    return findings.length
      ? `${findings.join('; ')}. Declare access: { caller, childScope, effect, outputs, members } (see layers/dev/po-style-system/src/services/designNamespace/access.ts).`
      : null;
  },
};
