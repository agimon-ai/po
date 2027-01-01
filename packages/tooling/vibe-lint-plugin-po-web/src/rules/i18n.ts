import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

import { projectPath, readSource } from './moduleGraph.js';

const COPY_ATTRIBUTES = new Set([
  'title',
  'label',
  'description',
  'placeholder',
  'alt',
  'aria-label',
  'aria-description',
  'aria-roledescription',
  'accessibilityLabel',
  'accessibilityHint',
]);

const ACTIVITY_GROUP_ROUTE = /\/(?:\(frontend\)\/)?activity-group\/[^/]+\.[jt]sx?$/u;

function isProductionSource(relativePath: string): boolean {
  const source = /(?:^|\/)src\//u.exec(relativePath);
  return (
    source !== null &&
    /\.[jt]sx?$/u.test(relativePath) &&
    relativePath.lastIndexOf('.') > source.index + source[0].length &&
    !/(?:^|\/)(?:tests?|__tests__|__mocks__|fixtures?|__fixtures__|generated|__generated__|dist|node_modules)(?:\/|$)/u.test(
      relativePath,
    ) &&
    !/\.(?:test|spec|stories|story|fixture|gen|generated)\.[jt]sx?$/u.test(relativePath)
  );
}

function isProductionClient(relativePath: string): boolean {
  return (
    isProductionSource(relativePath) &&
    !/\.(?:server|mcp)\.[jt]sx?$/u.test(relativePath) &&
    !relativePath.includes('/(backend)/')
  );
}

/** An exception applies only to its comment's line and the following line. */
function ignoredLines(sourceFile: ts.SourceFile, ruleId: string): Set<number> {
  const lines = new Set<number>();
  const { text } = sourceFile;
  if (!text.includes(`${ruleId}:`)) return lines;
  const visit = (node: ts.Node): void => {
    if (ts.isJsxText(node)) return;
    // Use parsed trivia boundaries; a standalone scanner cannot track JSX or template continuations.
    const comments = [
      ...(ts.getLeadingCommentRanges(text, node.pos) ?? []),
      ...(ts.getTrailingCommentRanges(text, node.pos) ?? []),
    ];
    for (const comment of comments) {
      const directive = text
        .slice(comment.pos, comment.end)
        .replace(/^\/\/|^\/\*|\*\/$/gu, '')
        .trim();
      if (
        !directive.startsWith(`${ruleId}:`) ||
        !/^\s*ignore\s+-\s*\S[^\r\n]*$/u.test(directive.slice(ruleId.length + 1))
      )
        continue;
      const { line } = sourceFile.getLineAndCharacterOfPosition(comment.end);
      lines.add(line);
      lines.add(line + 1);
    }
    for (const child of node.getChildren(sourceFile)) visit(child);
  };
  visit(sourceFile);
  return lines;
}

export const noUntranslatedJsx: RuleDefinition = {
  preflight: true,
  rule: 'Person-facing JSX and activity headings use translated messages, on web and native',
  rationale:
    'Literal text and accessibility copy bypass the selected language. Check JSX text, copy props (including inline branches and templates), and explicit activity headings. Copy computed elsewhere and translation quality are outside this check. Intentional brands, shortcuts and technical examples may use a local no-untranslated-jsx: ignore - <reason> comment.',
  check(filePath, configRoot) {
    const relativePath = projectPath(filePath, configRoot);
    if (relativePath === null || !isProductionClient(relativePath)) return null;
    const activityRoute = ACTIVITY_GROUP_ROUTE.test(relativePath);
    if (!activityRoute && !/\.[jt]sx$/u.test(relativePath)) return null;
    const sourceFile = readSource(filePath);
    if (!sourceFile) return null;
    const ignored = ignoredLines(sourceFile, 'no-untranslated-jsx');
    const findings: string[] = [];
    const report = (node: ts.Node, text: string): void => {
      const copy = text.trim();
      if (!/\p{L}/u.test(copy)) return;
      const position = node.getStart(sourceFile) + (ts.isJsxText(node) ? text.indexOf(copy) : 0);
      const line = sourceFile.getLineAndCharacterOfPosition(position).line;
      if (!ignored.has(line)) findings.push(`${line + 1}: ${JSON.stringify(copy.replace(/\s+/gu, ' ').slice(0, 80))}`);
    };
    const checkCopy = (value: ts.Expression): void => {
      if (ts.isStringLiteralLike(value)) report(value, value.text);
      else if (ts.isTemplateExpression(value)) {
        const copy = [value.head.text, ...value.templateSpans.map((span) => span.literal.text)].join('{…}');
        report(value, copy);
      } else if (ts.isConditionalExpression(value)) {
        checkCopy(value.whenTrue);
        checkCopy(value.whenFalse);
      } else if (ts.isParenthesizedExpression(value)) checkCopy(value.expression);
      else if (ts.isBinaryExpression(value)) {
        switch (value.operatorToken.kind) {
          case ts.SyntaxKind.AmpersandAmpersandToken:
            checkCopy(value.right);
            break;
          case ts.SyntaxKind.BarBarToken:
          case ts.SyntaxKind.QuestionQuestionToken:
          case ts.SyntaxKind.PlusToken:
            checkCopy(value.left);
            checkCopy(value.right);
            break;
        }
      }
    };
    const visit = (node: ts.Node): void => {
      if (ts.isJsxText(node)) report(node, node.text);
      else if (ts.isJsxAttribute(node) && node.initializer) {
        const name = node.name.getText(sourceFile);
        const value = ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer;
        if (value && COPY_ATTRIBUTES.has(name)) checkCopy(value);
      } else if (
        ts.isJsxExpression(node) &&
        (ts.isJsxElement(node.parent) || ts.isJsxFragment(node.parent)) &&
        node.expression
      ) {
        checkCopy(node.expression);
      } else if (
        activityRoute &&
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'defineActivityGroup' &&
        node.arguments[0] &&
        ts.isObjectLiteralExpression(node.arguments[0])
      ) {
        const label = node.arguments[0].properties.find(
          (prop) => ts.isPropertyAssignment(prop) && prop.name.getText(sourceFile) === 'label',
        );
        if (!label) report(node, 'Missing activity group label; the route name is not translated');
        else if (ts.isPropertyAssignment(label)) {
          const { initializer } = label;
          if (ts.isArrowFunction(initializer) && !ts.isBlock(initializer.body)) checkCopy(initializer.body);
          else checkCopy(initializer);
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    if (findings.length === 0) return null;
    return `${relativePath} contains untranslated UI copy (${findings.join('; ')}). Use t()/useT() with a literal owner-prefixed key and an English fallback. For intentional identifiers, add a same-line or preceding-line comment: no-untranslated-jsx: ignore - <reason>.`;
  },
};

export const noUntranslatedSurfaceCopy: RuleDefinition = {
  preflight: true,
  rule: 'Translate MCP tool widget titles and field labels, and person-facing client notifications',
  rationale:
    'Raw literals at these known presentation sinks are displayed outside normal JSX checks. Use translated output and keep tool argument values, service names, and notification payloads unchanged.',
  check(filePath, configRoot) {
    const relativePath = projectPath(filePath, configRoot);
    if (relativePath === null || !isProductionSource(relativePath)) return null;
    const widget = relativePath.endsWith('.mcp.tsx');
    const sourceFile = readSource(filePath);
    if (!sourceFile) return null;
    const ignored = ignoredLines(sourceFile, 'no-untranslated-surface-copy');
    const findings: string[] = [];
    const report = (value: ts.Expression): void => {
      const text = ts.isStringLiteralLike(value)
        ? value.text
        : ts.isTemplateExpression(value)
          ? [value.head.text, ...value.templateSpans.map((span) => span.literal.text)].join('{…}')
          : '';
      if (!/\p{L}/u.test(text)) return;
      const { line } = sourceFile.getLineAndCharacterOfPosition(value.getStart(sourceFile));
      if (!ignored.has(line)) findings.push(`${line + 1}: ${JSON.stringify(text.trim().slice(0, 80))}`);
    };
    const visit = (node: ts.Node): void => {
      if (widget && ts.isJsxAttribute(node) && node.initializer && ts.isIdentifier(node.name)) {
        const parent = node.parent.parent;
        const tag = parent.tagName.getText(sourceFile);
        const value = ts.isJsxExpression(node.initializer) ? node.initializer.expression : node.initializer;
        if (value && tag === 'McpToolFrame' && node.name.text === 'title') report(value);
        if (value && tag === 'McpToolFields' && node.name.text === 'fields' && ts.isArrayLiteralExpression(value)) {
          for (const entry of value.elements) {
            if (ts.isArrayLiteralExpression(entry) && entry.elements[0]) report(entry.elements[0]);
          }
        }
      } else if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
        const receiver = node.expression.expression;
        const request = node.arguments[0];
        if (
          node.expression.name.text === 'notify' &&
          ts.isPropertyAccessExpression(receiver) &&
          receiver.name.text === 'client' &&
          request &&
          ts.isObjectLiteralExpression(request)
        ) {
          for (const property of request.properties) {
            if (
              ts.isPropertyAssignment(property) &&
              (ts.isIdentifier(property.name) || ts.isStringLiteral(property.name)) &&
              ['title', 'subtitle', 'body'].includes(property.name.text)
            )
              report(property.initializer);
          }
        }
      }
      ts.forEachChild(node, visit);
    };
    visit(sourceFile);
    if (findings.length === 0) return null;
    return `${relativePath} contains untranslated surface copy (${findings.join('; ')}). Use a literal translation key and English fallback. For intentional text, add a same-line or preceding-line comment: no-untranslated-surface-copy: ignore - <reason>.`;
  },
};
