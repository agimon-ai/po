// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

const SOURCE_FILE_PATTERN = /\.[cm]?[jt]sx?$/u;
const DECLARATION_FILE_PATTERN = /\.d\.(?:cts|mts|ts)$/u;
const RUNTIME_SRC_PATTERN = /(?:^|\/)src\//u;
const SKIPPED_PATH_PATTERN =
  /(?:^|\/)src\/(?:bin|testing)\/|(?:^|\/)(?:tests?|__tests__)\/|\.(?:test|spec|stories)\.[cm]?[jt]sx?$/u;

const EFFECT_LOG_METHODS = new Set(['log', 'logTrace', 'logDebug', 'logInfo', 'logWarning', 'logError', 'logFatal']);
const EFFECT_RUN_WITH_METHODS = new Set(['runSyncWith', 'runSyncExitWith', 'runPromiseWith', 'runForkWith']);
const EFFECT_BARE_RUN_METHODS = new Set(['runSync', 'runSyncExit']);
const EMPTY_CONTEXT_OWNERS = new Set(['Context', 'ServiceMap']);
const CONTEXT_PROVIDERS = new Set(['provide', 'provideService', 'provideServiceEffect', 'provideContext']);

export interface EmptyContextLoggingFinding {
  readonly line: number;
  readonly kind: 'empty-context-run-with' | 'bare-run-sync';
}

function normalizePath(filePath: string): string {
  return filePath.replaceAll('\\', '/');
}

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (filePath.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (filePath.endsWith('.js') || filePath.endsWith('.mjs') || filePath.endsWith('.cjs')) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

function isPropertyCall(
  node: ts.Node,
  objectName: string,
  methodNames: ReadonlySet<string>,
): node is ts.CallExpression {
  return (
    ts.isCallExpression(node) &&
    ts.isPropertyAccessExpression(node.expression) &&
    ts.isIdentifier(node.expression.expression) &&
    node.expression.expression.text === objectName &&
    methodNames.has(node.expression.name.text)
  );
}

function isEmptyContextCall(node: ts.Expression | undefined): boolean {
  if (!node || !ts.isCallExpression(node)) return false;
  if (!ts.isPropertyAccessExpression(node.expression)) return false;
  return (
    ts.isIdentifier(node.expression.expression) &&
    EMPTY_CONTEXT_OWNERS.has(node.expression.expression.text) &&
    node.expression.name.text === 'empty'
  );
}

function containsEffectLogCall(root: ts.Node): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (isPropertyCall(node, 'Effect', EFFECT_LOG_METHODS)) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

function providesLoggerOrContext(root: ts.Node): boolean {
  let found = false;
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (isPropertyCall(node, 'Effect', CONTEXT_PROVIDERS)) {
      found = true;
      return;
    }
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      node.expression.expression.text === 'Logger' &&
      node.expression.name.text === 'withMinimumLogLevel'
    ) {
      found = true;
      return;
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return found;
}

export function findEmptyContextLoggingCalls(filePath: string, text: string): EmptyContextLoggingFinding[] {
  const sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, scriptKindFor(filePath));
  const findings: EmptyContextLoggingFinding[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      // Case 1: Effect.runSyncWith(Context.empty())(Effect.log*(...))
      if (
        ts.isCallExpression(node.expression) &&
        isPropertyCall(node.expression, 'Effect', EFFECT_RUN_WITH_METHODS) &&
        isEmptyContextCall(node.expression.arguments[0]) &&
        node.arguments.some((arg) => containsEffectLogCall(arg))
      ) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        findings.push({ line: line + 1, kind: 'empty-context-run-with' });
        return;
      }
      // Case 2: bare Effect.runSync(Effect.log*(...)) without explicit logger/context layer
      if (
        isPropertyCall(node, 'Effect', EFFECT_BARE_RUN_METHODS) &&
        node.arguments.some((arg) => containsEffectLogCall(arg) && !providesLoggerOrContext(arg))
      ) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        findings.push({ line: line + 1, kind: 'bare-run-sync' });
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return findings;
}

export const noEmptyContextLogging: RuleDefinition = {
  preflight: true,
  rule: 'Runtime sources must not run Effect.log* with Context.empty() or bare Effect.runSync',
  rationale:
    'Detached Effect.runSyncWith(Context.empty())(Effect.log*) and bare Effect.runSync(Effect.log*) bypass host Logger.CurrentLoggers and References.MinimumLogLevel. Run logging with a bound host/scope context or use a leveled PoLogger.',
  check(filePath, configRoot) {
    const normalizedFull = normalizePath(filePath);
    const relative = normalizePath(path.relative(configRoot, filePath));
    if (!SOURCE_FILE_PATTERN.test(normalizedFull) || DECLARATION_FILE_PATTERN.test(normalizedFull)) return null;
    if (!RUNTIME_SRC_PATTERN.test(relative) && !RUNTIME_SRC_PATTERN.test(normalizedFull)) return null;
    if (SKIPPED_PATH_PATTERN.test(relative) || SKIPPED_PATH_PATTERN.test(normalizedFull)) return null;
    if (!fs.existsSync(filePath)) return null;
    const text = fs.readFileSync(filePath, 'utf8');
    const findings = findEmptyContextLoggingCalls(filePath, text);
    if (findings.length === 0) return null;
    const lines = findings
      .slice(0, 6)
      .map((f) => f.line)
      .join(', ');
    const suffix = findings.length > 6 ? `, +${findings.length - 6} more` : '';
    return `Found ${findings.length} detached Effect.log* call(s) bypassing host logger context (lines: ${lines}${suffix}). Bind host/scope context or use PoLogger / leveledLogger.`;
  },
};
