// sync: vibe-lint preflight checks run synchronously.
import * as fs from 'node:fs';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { projectPath } from './manifestEntries.js';

function method(call: ts.CallExpression): string {
  let target: ts.Expression = call.expression;
  while (ts.isNonNullExpression(target) || ts.isParenthesizedExpression(target)) target = target.expression;
  if (ts.isPropertyAccessExpression(target)) return target.name.text;
  return ts.isIdentifier(target) ? target.text : '';
}

function startupHook(node: ts.Node): boolean {
  return (
    ts.isObjectLiteralExpression(node) &&
    node.properties.some(
      (p) =>
        ts.isPropertyAssignment(p) &&
        p.name.getText() === 'event' &&
        ts.isStringLiteral(p.initializer) &&
        ['session_start', 'session_ready'].includes(p.initializer.text),
    )
  );
}

function readinessProxy(node: ts.Node, polling = false): boolean {
  if (ts.isPropertyAccessExpression(node)) {
    if (polling && node.name.text === 'admissionReady') return true;
    if (node.name.text === 'started' && /(?:^|[.])session$/u.test(node.expression.getText())) return true;
    if (
      node.name.text === 'ready' &&
      ts.isCallExpression(node.expression) &&
      method(node.expression) === 'inspectCapabilities'
    )
      return true;
  }
  if (!polling && ts.isCallExpression(node) && method(node) === 'isLive') return true;
  return ts.forEachChild(node, (child) => readinessProxy(child, polling) || undefined) === true;
}

function guardFor(parent: ts.Node, child: ts.Node): ts.Expression | undefined {
  if (ts.isIfStatement(parent)) return parent.expression;
  if (ts.isConditionalExpression(parent)) return parent.condition;
  if (
    ts.isBinaryExpression(parent) &&
    parent.right === child &&
    [ts.SyntaxKind.AmpersandAmpersandToken, ts.SyntaxKind.BarBarToken].includes(parent.operatorToken.kind)
  )
    return parent.left;
  return;
}

function manualRevival(options: ts.Expression | undefined): boolean {
  if (!options || options.getText() === 'undefined') return true;
  if (!ts.isObjectLiteralExpression(options)) return false;
  return !options.properties.some(
    (p) =>
      ts.isSpreadAssignment(p) ||
      (ts.isPropertyAssignment(p) &&
        p.name.getText() === 'automatic' &&
        p.initializer.kind !== ts.SyntaxKind.FalseKeyword),
  );
}

const TRANSIENT_DISPATCH_ERROR_PHRASES = [
  'headless dispatch is blocked',
  'provider is reloading',
  'is reloading. try again',
  'the headless host is disposed',
  'selection is coherently applied',
  'selection is not coherently applied',
  'stale generation',
] as const;
const TRANSIENT_DISPATCH_ERROR_PREFILTER = new RegExp(
  TRANSIENT_DISPATCH_ERROR_PHRASES.map((phrase) => phrase.replace(/[.*+?^${}()|[\]\\]/gu, '\\$&')).join('|'),
  'iu',
);
const SELECTION_LISTENER_METHODS = new Set(['subscribeSelection', 'onSelectionChanged']);
const EXTERNAL_READINESS_BARRIERS = new Set(['awaitSessionAdmission', 'awaitDispatchReady', 'acquireReadyLease']);

function isScheduleSpaced(call: ts.CallExpression): boolean {
  return (
    ts.isPropertyAccessExpression(call.expression) &&
    call.expression.name.text === 'spaced' &&
    ts.isIdentifier(call.expression.expression) &&
    call.expression.expression.text === 'Schedule'
  );
}

function isEffectSleep(call: ts.CallExpression): boolean {
  return (
    ts.isPropertyAccessExpression(call.expression) &&
    call.expression.name.text === 'sleep' &&
    ts.isIdentifier(call.expression.expression) &&
    call.expression.expression.text === 'Effect'
  );
}

function pollingScope(node: ts.Node): ts.Node | undefined {
  for (let current: ts.Node = node; current.parent; current = current.parent) {
    const parent = current.parent;
    if (ts.isCallExpression(parent)) {
      const name = method(parent);
      if (name === 'pipe') return parent;
      if (name === 'repeat' || name === 'retry') {
        if (parent.parent && ts.isCallExpression(parent.parent) && method(parent.parent) === 'pipe') {
          return parent.parent;
        }
        return parent;
      }
    }
    if (ts.isForStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent)) return parent;
    if (ts.isFunctionLike(parent)) return parent;
  }
  return undefined;
}

function polling(node: ts.Node): boolean {
  if (!ts.isCallExpression(node)) return false;
  if (method(node) === 'setInterval') {
    const callback = node.arguments[0];
    return (
      !!callback &&
      (ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) &&
      readinessProxy(callback, true)
    );
  }
  if (isScheduleSpaced(node)) {
    const scope = pollingScope(node);
    return !!scope && readinessProxy(scope, true);
  }
  if (isEffectSleep(node)) {
    for (let current: ts.Node = node; current.parent; current = current.parent) {
      const parent = current.parent;
      if (ts.isForStatement(parent) || ts.isWhileStatement(parent) || ts.isDoStatement(parent))
        return readinessProxy(parent, true);
      if (ts.isFunctionLike(parent)) break;
    }
  }
  return false;
}

function hasTransientDispatchPhrase(text: string): boolean {
  return TRANSIENT_DISPATCH_ERROR_PREFILTER.test(text);
}

function regexLiteralSource(node: ts.Expression): string | undefined {
  if (!ts.isRegularExpressionLiteral(node)) return undefined;
  const end = node.text.lastIndexOf('/');
  return end > 0 ? node.text.slice(1, end) : undefined;
}

function matchesTransientDispatchError(node: ts.Node): boolean {
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind;
    if (
      op === ts.SyntaxKind.EqualsEqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
      op === ts.SyntaxKind.EqualsEqualsToken ||
      op === ts.SyntaxKind.ExclamationEqualsToken
    ) {
      return (
        (ts.isStringLiteralLike(node.left) && hasTransientDispatchPhrase(node.left.text)) ||
        (ts.isStringLiteralLike(node.right) && hasTransientDispatchPhrase(node.right.text))
      );
    }
  }
  if (ts.isCaseClause(node)) {
    return ts.isStringLiteralLike(node.expression) && hasTransientDispatchPhrase(node.expression.text);
  }
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const name = node.expression.name.text;
    const arg = node.arguments[0];
    if (name === 'test') {
      const pattern = regexLiteralSource(node.expression.expression);
      return pattern !== undefined && hasTransientDispatchPhrase(pattern);
    }
    if (!arg) return false;
    if (name === 'includes' || name === 'startsWith' || name === 'endsWith') {
      return ts.isStringLiteralLike(arg) && hasTransientDispatchPhrase(arg.text);
    }
    if (name === 'match') {
      const pattern = ts.isStringLiteralLike(arg) ? arg.text : regexLiteralSource(arg);
      return pattern !== undefined && hasTransientDispatchPhrase(pattern);
    }
  }
  return false;
}

function violation(call: ts.CallExpression): string | undefined {
  const name = method(call);
  if (polling(call))
    return 'Do not poll session or dispatch readiness with Schedule.spaced/Effect.sleep/setInterval. Declare readiness via defineRoot/defineReadinessContract or await host.awaitDispatchReady() / subscribe with onAdmissionReady (see skill help-how-to-create-plugin).';
  if (name === 'onAdmissionReady' || name === 'onSessionAvailable') {
    if (ts.isExpressionStatement(call.parent) || ts.isVoidExpression(call.parent))
      return 'Keep the unsubscribe function from ' + name + ' and release it on scope teardown.';
    return;
  }
  if (EXTERNAL_READINESS_BARRIERS.has(name)) {
    for (let node: ts.Node = call; node.parent; node = node.parent) {
      const parent = node.parent;
      const owner = ts.isCallExpression(parent) ? method(parent) : '';
      if (['onAdmissionReady', 'forkScoped', 'forkIn', 'forkChild'].includes(owner)) break;
      if (SELECTION_LISTENER_METHODS.has(owner))
        return (
          'Selection listeners must not await their own external readiness barrier (' +
          name +
          '). Use candidate-local setup or move dispatch-dependent work to post-commit activation via Effect.forkScoped (see skill help-how-to-create-plugin).'
        );
    }
  }
  if (!['admitMessage', 'awaitSessionAdmission', 'revive'].includes(name)) return;
  for (let node: ts.Node = call; node.parent; node = node.parent) {
    const parent = node.parent;
    const owner = ts.isCallExpression(parent) ? method(parent) : '';
    const startup = startupHook(parent);
    if (name === 'awaitSessionAdmission' && ['onAdmissionReady', 'forkScoped', 'forkIn', 'forkChild'].includes(owner))
      return;
    if (name === 'awaitSessionAdmission' && (startup || owner === 'defineRoot'))
      return 'Do not block startup on awaitSessionAdmission. Subscribe with onAdmissionReady and release on teardown.';
    if (
      name === 'revive' &&
      (startup || owner === 'onSessionAvailable' || owner === 'onAdmissionReady') &&
      manualRevival(call.arguments[1])
    )
      return 'Recovery must use revive(id, { automatic: true }) and respect paused and not_found. Reserve manual revival for explicit actions.';
    if (name !== 'admitMessage') continue;
    if (startup || owner === 'subscribeSelection')
      return 'Startup and selection are not admission. Re-drain owed work from onAdmissionReady instead.';
    const guard = guardFor(parent, node);
    if (guard && guard !== node && readinessProxy(guard))
      return 'Session membership, started and capability flags do not guarantee admission. Use onAdmissionReady and revalidate at placement.';
    if (owner === 'onAdmissionReady') {
      const id = call.arguments[2];
      if (
        !id ||
        id.getText() === 'undefined' ||
        (ts.isStringLiteral(id) && !id.text.trim()) ||
        (ts.isCallExpression(id) && ['randomUUID', 'random', 'now'].includes(method(id)))
      )
        return 'Replay requires a stable request ID from the durable record as the third argument to admitMessage.';
      return;
    }
  }
  return;
}

export const sessionAdmissionBoundary: RuleDefinition = {
  preflight: true,
  rule: 'Use scoped admission notifications for durable delivery and preserve explicit stops during recovery.',
  rationale:
    'A mounted session may not accept input yet. Startup cannot wait on itself, and retry must not duplicate delivery or override a pause.',
  check(filePath, configRoot) {
    const file = projectPath(filePath, configRoot);
    if (
      !file ||
      !/(?:^|\/)src\/(?:extensions|services)\//u.test(file) ||
      !/\.[cm]?tsx?$/u.test(file) ||
      file.includes('/(frontend)/') ||
      file.endsWith('.d.ts')
    )
      return null;
    if (!fs.existsSync(filePath)) return null;
    const text = fs.readFileSync(filePath, 'utf8');
    if (
      !/admitMessage|awaitSessionAdmission|awaitDispatchReady|acquireReadyLease|onAdmissionReady|onSessionAvailable|subscribeSelection|onSelectionChanged|revive|setInterval|Schedule|spaced|sleep/u.test(
        text,
      ) &&
      !TRANSIENT_DISPATCH_ERROR_PREFILTER.test(text)
    )
      return null;
    const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
    const errors: string[] = [];
    function visit(node: ts.Node): void {
      if (matchesTransientDispatchError(node)) {
        errors.push(
          'Line ' +
            (source.getLineAndCharacterOfPosition(node.getStart()).line + 1) +
            ': Do not match transient reload/dispatch readiness errors by exact message string. Use typed readiness contracts (defineReadinessContract), awaitDispatchReady(), or typed protocol error checks (isPoProtocolError(error, RELOADING)) instead (see skill help-how-to-create-plugin).',
        );
      } else if (ts.isCallExpression(node)) {
        const message = violation(node);
        if (message)
          errors.push('Line ' + (source.getLineAndCharacterOfPosition(node.getStart()).line + 1) + ': ' + message);
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    return errors.length ? errors.join('\n') : null;
  },
};
