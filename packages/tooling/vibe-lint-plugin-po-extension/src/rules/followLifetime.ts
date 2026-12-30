import type { SyncRuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { readSource } from './edgePortable.js';

function localDeclarations(body: ts.Block): Set<string> {
  const names = new Set<string>();
  function collect(node: ts.Node): void {
    if (ts.isFunctionLike(node)) return;
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) names.add(node.name.text);
    ts.forEachChild(node, collect);
  }
  collect(body);
  return names;
}

function callbackAnalysis(callback: ts.Expression | undefined): {
  registers: boolean;
  cleanup: boolean;
  leaksParam: boolean;
} {
  if (!callback || !(ts.isArrowFunction(callback) || ts.isFunctionExpression(callback)) || !ts.isBlock(callback.body))
    return { registers: false, cleanup: false, leaksParam: false };
  const param = callback.parameters[0]?.name;
  const paramName = param && ts.isIdentifier(param) ? param.text : undefined;
  const locals = localDeclarations(callback.body);
  let registers = false;
  let cleanup = false;
  let leaksParam = false;
  function inspect(node: ts.Node): void {
    if (ts.isFunctionLike(node)) return;
    if (ts.isReturnStatement(node) && node.expression) cleanup = true;
    if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      /^(?:register|subscribe)/u.test(node.expression.name.text)
    )
      registers = true;
    if (
      paramName &&
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.right) &&
      node.right.text === paramName &&
      ts.isIdentifier(node.left) &&
      !locals.has(node.left.text)
    )
      leaksParam = true;
    ts.forEachChild(node, inspect);
  }
  inspect(callback.body);
  return { registers, cleanup, leaksParam };
}

export const followLifetime: SyncRuleDefinition = {
  preflight: true,
  rule: 'Own scope follow handles and release registrations when their provider withdraws',
  rationale: 'A subscription that outlives its owner can publish stale capabilities after a generation swap.',
  check(filePath) {
    if (!/\/src\/(?:extensions|services)\//u.test(filePath.replaceAll('\\', '/')) || !filePath.endsWith('.ts'))
      return null;
    const source = readSource(filePath);
    if (!source) return null;
    const problems: string[] = [];
    function visit(node: ts.Node): void {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ['follow', 'followLeased', 'followDeferredDestructive'].includes(node.expression.name.text) &&
        node.arguments.length >= 2
      ) {
        const line = node.getSourceFile().getLineAndCharacterOfPosition(node.getStart()).line + 1;
        let parent = node.parent;
        while (ts.isAwaitExpression(parent) || ts.isParenthesizedExpression(parent)) parent = parent.parent;
        if (ts.isExpressionStatement(parent) || ts.isVoidExpression(parent))
          problems.push('Capture and finalize the follow stop handle at line ' + line);
        const analysis = callbackAnalysis(node.arguments[1]);
        if (analysis.registers && !analysis.cleanup) problems.push('Return registration cleanup at line ' + line);
        if (analysis.leaksParam && !analysis.cleanup)
          problems.push(
            'Do not capture an unleased followed service outside its callback at line ' +
              line +
              '; use followLeased / DiReadyLease and clear on teardown (see skill help-how-to-create-plugin)',
          );
      }
      ts.forEachChild(node, visit);
    }
    visit(source);
    return problems.join('; ') || null;
  },
};
