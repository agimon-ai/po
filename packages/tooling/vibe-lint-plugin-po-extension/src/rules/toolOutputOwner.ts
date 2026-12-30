// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

const SOURCE_IN_SRC = /(?:^|\/)src\//u;
const SOURCE_EXTENSION = /\.[cm]?[jt]sx?$/u;
const IGNORED_SOURCE = /\/(?:tests?|dist|node_modules)\/|\.(?:test|d)\.[cm]?[jt]sx?$/u;

const PI_CODING_AGENT_SPECIFIER = /pi-coding-agent(?:\/|$)/u;
const FORBIDDEN_PI_TRUNCATE = new Set(['truncateHead', 'truncateTail']);

const TOOL_CALL_ID_STRING_METHODS = new Set([
  'startsWith',
  'endsWith',
  'includes',
  'match',
  'matchAll',
  'search',
  'indexOf',
  'lastIndexOf',
]);

const SAFETY_CAP_NAME = /(?:_SAFETY_|^SAFETY_|^MAX_CAPTURED_OUTPUT_BYTES$|^MAX_BUFFER_)/u;
const SAFETY_CAP_COMMENT = /(?:\/\/|\/\*)\s*safety-cap:/iu;

const NON_TOOL_EXECUTE_RECEIVER =
  /^(?:db|sql|tx|stmt|statement|query|prepared|client|conn|connection|driver|runtime|program|workflow|pipeline|command|step|job|task|effect|runner|sandbox|host|session|service|engine|store|repo|pool|options)$/iu;

const TOOL_EXECUTE_RECEIVER = /tool|wrapper|handler|delegate/iu;

const NON_TEXT_SLICE_RECEIVER =
  /^(?:items|entries|files|matches|rows|records|nodes|edges|events|messages|tools|keys|values|args|parts|segments|tokens|ids|paths|dirs|folders|chunks|blocks|frames|steps|tasks|jobs|runs|sessions|users|members|targets|candidates|options|commands|calls|results|list|arr|array|slice|head|tail|id|uuid|sha|hash|digest|commit|date|iso|timestamp|prefix|suffix|ext|slug)$/iu;

const TEXT_SLICE_RECEIVER =
  /^(?:text|output|stdout|stderr|body|content|summary|message|preview|snippet|raw|response|payload|str|string|formatted|rendered|diff|log|logs|excerpt|detail|error|err|msg|stdoutText|stderrText|resultText|fullText|rawText|combined|combinedText|markdown|html|json|serialized|description|prompt|caption|note|transcript|buffer)$/iu;

const TEXT_SLICE_SUFFIX =
  /(?:Text|Output|Body|Content|Summary|Preview|Message|Snippet|String|Markdown|Json|Log|Logs|Diff|Excerpt|Payload|Response)$/u;

const TEXT_CAP_IDENTIFIER =
  /chars|bytes|len|length|budget|max_?output|max_?text|max_?body|max_?preview|max_?summary|max_?result|max_?content|max_?snippet|truncat/iu;

const NAMESPACE_OBJECT_KEYS = new Set(['name', 'declarations', 'access', 'when', 'members', 'portable', 'childTools']);

function lineOf(source: ts.SourceFile, node: ts.Node): number {
  return source.getLineAndCharacterOfPosition(node.getStart(source)).line + 1;
}

function unwrap(expr: ts.Expression): ts.Expression {
  let current = expr;
  while (
    ts.isParenthesizedExpression(current) ||
    ts.isAsExpression(current) ||
    ts.isSatisfiesExpression(current) ||
    ts.isNonNullExpression(current)
  ) {
    current = current.expression;
  }
  return current;
}

function hasTextContentObject(source: ts.SourceFile): boolean {
  let found = false;
  const isInsideContentProp = (node: ts.Node): boolean => {
    let cur: ts.Node | undefined = node.parent;
    while (cur) {
      if (ts.isPropertyAssignment(cur) && ts.isIdentifier(cur.name) && cur.name.text === 'content') return true;
      if (ts.isFunctionLike(cur)) return false;
      cur = cur.parent;
    }
    return false;
  };
  const visit = (node: ts.Node): void => {
    if (found) return;
    if (ts.isObjectLiteralExpression(node) && isInsideContentProp(node)) {
      let hasTypeText = false;
      let hasTextProp = false;
      for (const prop of node.properties) {
        if (!ts.isPropertyAssignment(prop) && !ts.isShorthandPropertyAssignment(prop)) continue;
        const name = ts.isIdentifier(prop.name) ? prop.name.text : undefined;
        if (name === 'type' && ts.isPropertyAssignment(prop)) {
          const val = unwrap(prop.initializer);
          if (ts.isStringLiteralLike(val) && val.text === 'text') hasTypeText = true;
        }
        if (name === 'text') hasTextProp = true;
      }
      if (hasTypeText && hasTextProp) {
        found = true;
        return;
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(source);
  return found;
}

function detectScope(source: ts.SourceFile, normalizedPath: string): { toolScope: boolean; namespaceScope: boolean } {
  const text = source.text;
  const toolPath =
    /\/tool\/[^/]+\.server\.[cm]?tsx?$/u.test(normalizedPath) || /Tool\/index\.[cm]?tsx?$/u.test(normalizedPath);
  const toolScope =
    toolPath ||
    text.includes('PoHeadlessToolResult') ||
    text.includes('PoHeadlessTool') ||
    text.includes('defineServerTool') ||
    hasTextContentObject(source);

  const namespacePath = /Namespace\//u.test(normalizedPath) || /namespace\.[cm]?tsx?$/iu.test(normalizedPath);
  const namespaceScope =
    namespacePath ||
    text.includes('PoCodemodeNamespace') ||
    text.includes('PoCodemodeRun') ||
    /\bcodemode\s*\.\s*register\s*\(/u.test(text);

  return { toolScope, namespaceScope };
}

function isToolCallIdExpr(node: ts.Expression): boolean {
  const expr = unwrap(node);
  if (ts.isIdentifier(expr) && expr.text === 'toolCallId') return true;
  if (ts.isPropertyAccessExpression(expr) && expr.name.text === 'toolCallId') return true;
  return false;
}

function receiverName(expr: ts.Expression): string | null {
  const current = unwrap(expr);
  if (ts.isIdentifier(current)) return current.text;
  if (ts.isPropertyAccessExpression(current)) return current.name.text;
  if (ts.isCallExpression(current) && ts.isPropertyAccessExpression(current.expression)) {
    return receiverName(current.expression.expression);
  }
  return null;
}

function isStringProducingReceiver(expr: ts.Expression): boolean {
  const current = unwrap(expr);
  if (ts.isTemplateExpression(current) || ts.isNoSubstitutionTemplateLiteral(current) || ts.isStringLiteral(current)) {
    return true;
  }
  if (ts.isCallExpression(current)) {
    if (ts.isIdentifier(current.expression) && current.expression.text === 'String') return true;
    if (ts.isPropertyAccessExpression(current.expression)) {
      const method = current.expression.name.text;
      if (
        method === 'join' ||
        method === 'trim' ||
        method === 'trimStart' ||
        method === 'trimEnd' ||
        method === 'stringify'
      ) {
        return true;
      }
    }
  }
  return false;
}

function containsSafetyCapName(node: ts.Node): boolean {
  let found = false;
  const visit = (child: ts.Node): void => {
    if (found) return;
    if (ts.isIdentifier(child) && SAFETY_CAP_NAME.test(child.text)) {
      found = true;
      return;
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

function hasSafetyCapAnnotation(source: ts.SourceFile, node: ts.Node, lines: readonly string[]): boolean {
  const lineIndex = source.getLineAndCharacterOfPosition(node.getStart(source)).line;
  const currentLine = lines[lineIndex] ?? '';
  const prevLine = lineIndex > 0 ? (lines[lineIndex - 1] ?? '') : '';
  if (SAFETY_CAP_COMMENT.test(currentLine) || SAFETY_CAP_COMMENT.test(prevLine)) return true;

  let cur: ts.Node | undefined = node;
  while (cur) {
    if (ts.isVariableDeclaration(cur) && ts.isIdentifier(cur.name) && SAFETY_CAP_NAME.test(cur.name.text)) {
      return true;
    }
    if (ts.isStatement(cur)) {
      const stmtLine = source.getLineAndCharacterOfPosition(cur.getStart(source)).line;
      const stmtPrev = stmtLine > 0 ? (lines[stmtLine - 1] ?? '') : '';
      if (SAFETY_CAP_COMMENT.test(stmtPrev)) return true;
      break;
    }
    cur = cur.parent;
  }
  return false;
}

function isInsideTextBlockInitializer(node: ts.Node): boolean {
  let cur: ts.Node | undefined = node.parent;
  while (cur) {
    if (ts.isPropertyAssignment(cur) && ts.isIdentifier(cur.name) && cur.name.text === 'text') {
      const obj = cur.parent;
      if (ts.isObjectLiteralExpression(obj)) {
        for (const prop of obj.properties) {
          if (
            ts.isPropertyAssignment(prop) &&
            ts.isIdentifier(prop.name) &&
            prop.name.text === 'type' &&
            ts.isStringLiteralLike(unwrap(prop.initializer)) &&
            (unwrap(prop.initializer) as ts.StringLiteralLike).text === 'text'
          ) {
            return true;
          }
        }
      }
    }
    if (ts.isFunctionLike(cur)) break;
    cur = cur.parent;
  }
  return false;
}

function numericLiteralValue(expr: ts.Expression): number | null {
  const current = unwrap(expr);
  if (ts.isNumericLiteral(current)) return Number(current.text);
  return null;
}

function containsTextCapIdentifier(node: ts.Node): boolean {
  let found = false;
  const visit = (child: ts.Node): void => {
    if (found) return;
    if (ts.isIdentifier(child) && TEXT_CAP_IDENTIFIER.test(child.text)) {
      found = true;
      return;
    }
    ts.forEachChild(child, visit);
  };
  visit(node);
  return found;
}

function isCodemodeToolContextCall(expr: ts.Expression): boolean {
  const current = unwrap(expr);
  if (!ts.isCallExpression(current)) return false;
  if (ts.isIdentifier(current.expression)) return current.expression.text === 'codemodeToolContext';
  if (ts.isPropertyAccessExpression(current.expression)) {
    return current.expression.name.text === 'codemodeToolContext';
  }
  return false;
}

function isCodemodeContextArg(expr: ts.Expression | undefined, stampedVars: ReadonlySet<string>): boolean {
  if (!expr) return false;
  const current = unwrap(expr);
  if (isCodemodeToolContextCall(current)) return true;
  if (ts.isIdentifier(current) && stampedVars.has(current.text)) return true;
  if (ts.isConditionalExpression(current)) {
    return isCodemodeContextArg(current.whenTrue, stampedVars) && isCodemodeContextArg(current.whenFalse, stampedVars);
  }
  return false;
}

function isNamespaceBindFunction(node: ts.Node, namespaceScope: boolean): ts.FunctionLikeDeclaration | null {
  let fn: ts.FunctionLikeDeclaration | null = null;
  let owner: ts.Node | undefined;

  if (ts.isMethodDeclaration(node) && ts.isIdentifier(node.name) && node.name.text === 'bind') {
    fn = node;
    owner = node.parent;
  } else if (ts.isPropertyAssignment(node) && ts.isIdentifier(node.name) && node.name.text === 'bind') {
    const init = unwrap(node.initializer);
    if (ts.isArrowFunction(init) || ts.isFunctionExpression(init)) {
      fn = init;
      owner = node.parent;
    }
  }

  if (!fn || fn.parameters.length === 0) return null;
  if (namespaceScope) return fn;

  if (owner && ts.isObjectLiteralExpression(owner)) {
    const hasNamespaceSibling = owner.properties.some(
      (prop) => prop.name && ts.isIdentifier(prop.name) && NAMESPACE_OBJECT_KEYS.has(prop.name.text),
    );
    if (hasNamespaceSibling) return fn;
  }
  return null;
}

function collectStampedVars(root: ts.Node): Set<string> {
  const vars = new Set<string>();
  const visit = (node: ts.Node): void => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer &&
      isCodemodeToolContextCall(node.initializer)
    ) {
      vars.add(node.name.text);
    }
    ts.forEachChild(node, visit);
  };
  visit(root);
  return vars;
}

export const toolOutputOwner: RuleDefinition = {
  preflight: true,
  rule: 'Tool output trimming must use @agimon-ai/po-core/toolOutput and namespace tool.execute calls must pass codemodeToolContext',
  rationale:
    'One output owner prevents double trimming and silent data loss across direct and code-mode calls. Direct tools trim via boundToolText/trimToolText gated by forModel(context), namespaces pass codemodeToolContext(context) to tool.execute, and neither detects code mode through toolCallId string heuristics or direct pi-coding-agent truncate imports.',
  check(filePath) {
    const normalized = filePath.replaceAll('\\', '/');
    if (
      !SOURCE_IN_SRC.test(normalized) ||
      !SOURCE_EXTENSION.test(normalized) ||
      IGNORED_SOURCE.test(normalized) ||
      !fs.existsSync(filePath)
    ) {
      return null;
    }
    const text = fs.readFileSync(filePath, 'utf8');
    if (
      !text.includes('pi-coding-agent') &&
      !text.includes('toolCallId') &&
      !text.includes('.slice(') &&
      !text.includes('.execute(')
    ) {
      return null;
    }

    const source = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true);
    const { toolScope, namespaceScope } = detectScope(source, normalized);
    const inOutputOwnerScope = toolScope || namespaceScope;
    const lines = text.split('\n');
    const findings: string[] = [];

    const checkBindBody = (bindFn: ts.FunctionLikeDeclaration): void => {
      const stampedVars = collectStampedVars(bindFn);
      const walkBind = (node: ts.Node): void => {
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'execute'
        ) {
          const recv = receiverName(node.expression.expression);
          const isNonTool = recv !== null && NON_TOOL_EXECUTE_RECEIVER.test(recv);
          const looksLikeTool =
            !isNonTool && ((recv !== null && TOOL_EXECUTE_RECEIVER.test(recv)) || node.arguments.length >= 3);
          if (looksLikeTool && (node.arguments.length < 5 || !isCodemodeContextArg(node.arguments[4], stampedVars))) {
            findings.push(
              `namespace bind() calls .execute() without codemodeToolContext(...) at line ${lineOf(source, node)}`,
            );
          }
        }
        ts.forEachChild(node, walkBind);
      };
      if (bindFn.body) walkBind(bindFn.body);
    };

    const visit = (node: ts.Node): void => {
      // (b) Direct pi-coding-agent truncateHead / truncateTail imports
      if (
        ts.isImportDeclaration(node) &&
        ts.isStringLiteralLike(node.moduleSpecifier) &&
        PI_CODING_AGENT_SPECIFIER.test(node.moduleSpecifier.text) &&
        node.importClause?.namedBindings &&
        ts.isNamedImports(node.importClause.namedBindings)
      ) {
        const bad = node.importClause.namedBindings.elements
          .map((el) => (el.propertyName ?? el.name).text)
          .filter((name) => FORBIDDEN_PI_TRUNCATE.has(name));
        if (bad.length > 0) {
          findings.push(
            `direct pi-coding-agent ${bad.join('/')} import at line ${lineOf(source, node)} (use @agimon-ai/po-core/toolOutput)`,
          );
        }
      }

      // (d) Namespace bind(run) calling tool.execute(...) without codemodeToolContext(...)
      const bindFn = isNamespaceBindFunction(node, namespaceScope);
      if (bindFn) {
        checkBindBody(bindFn);
      }

      if (inOutputOwnerScope) {
        // (c) Code-mode detection via toolCallId string/regex checks
        if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
          const method = node.expression.name.text;
          if (TOOL_CALL_ID_STRING_METHODS.has(method) && isToolCallIdExpr(node.expression.expression)) {
            findings.push(
              `code-mode detection via toolCallId.${method}() at line ${lineOf(source, node)} (use forModel(context))`,
            );
          } else if (
            (method === 'test' || method === 'exec') &&
            node.arguments.length >= 1 &&
            isToolCallIdExpr(node.arguments[0]!)
          ) {
            findings.push(
              `code-mode detection via regex.${method}(toolCallId) at line ${lineOf(source, node)} (use forModel(context))`,
            );
          }
        } else if (
          ts.isBinaryExpression(node) &&
          (node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
            node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken ||
            node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsToken ||
            node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsToken)
        ) {
          const leftVal = unwrap(node.left);
          const rightVal = unwrap(node.right);
          const leftIsId = isToolCallIdExpr(leftVal);
          const rightIsId = isToolCallIdExpr(rightVal);
          const other = leftIsId ? rightVal : rightIsId ? leftVal : null;
          if (other && ts.isStringLiteralLike(other) && other.text.length > 0) {
            findings.push(
              `code-mode detection via toolCallId string comparison at line ${lineOf(source, node)} (use forModel(context))`,
            );
          }
        }

        // (a) Ad-hoc start-only .slice(0, N) cuts
        if (
          ts.isCallExpression(node) &&
          ts.isPropertyAccessExpression(node.expression) &&
          node.expression.name.text === 'slice' &&
          node.arguments.length === 2 &&
          numericLiteralValue(node.arguments[0]!) === 0
        ) {
          const limitArg = node.arguments[1]!;
          const unwrappedLimit = unwrap(limitArg);
          const isNegativeEnd =
            ts.isPrefixUnaryExpression(unwrappedLimit) && unwrappedLimit.operator === ts.SyntaxKind.MinusToken;
          if (!isNegativeEnd && !containsSafetyCapName(limitArg) && !hasSafetyCapAnnotation(source, node, lines)) {
            const insideTextBlock = isInsideTextBlockInitializer(node);
            const recv = receiverName(node.expression.expression);
            const isNonTextRecv = recv !== null && NON_TEXT_SLICE_RECEIVER.test(recv);
            const isTextRecv =
              (recv !== null && (TEXT_SLICE_RECEIVER.test(recv) || TEXT_SLICE_SUFFIX.test(recv))) ||
              isStringProducingReceiver(node.expression.expression);
            const limitNum = numericLiteralValue(limitArg);
            const isLargeNumeric = limitNum !== null && limitNum >= 100;
            const isSmallNumeric = limitNum !== null && limitNum < 32;
            const hasTextCap = containsTextCapIdentifier(limitArg);

            if (
              insideTextBlock ||
              (!isNonTextRecv && !isSmallNumeric && (isTextRecv || isLargeNumeric || hasTextCap))
            ) {
              findings.push(
                `ad-hoc start-only .slice(0, ...) cut at line ${lineOf(source, node)} (use boundToolText/trimToolText from @agimon-ai/po-core/toolOutput, or mark safety caps with *_SAFETY_* or // safety-cap:)`,
              );
            }
          }
        }
      }

      ts.forEachChild(node, visit);
    };

    visit(source);
    return findings.length > 0 ? findings.join('; ') : null;
  },
};
