// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

const CHORD = /^@earendil-works\/chord(?:\/|$)/u;

export const noChordImport: RuleDefinition = {
  preflight: true,
  rule: 'Never import @earendil-works/chord; use @agimon-ai/po-contract for the vocabulary and @agimon-ai/po-transport for the wire',
  rationale:
    'Po owns its protocol vocabulary and wire. Chord shipped breaking releases and is no longer a dependency, so any import of it fails to resolve or pulls a second protocol back in.',
  check(filePath) {
    if (!/\.[cm]?[jt]sx?$/u.test(filePath) || !fs.existsSync(filePath)) return null;
    const text = fs.readFileSync(filePath, 'utf8');
    if (!text.includes('@earendil-works/chord')) return null;
    const problems = new Set<string>();
    const checkSpecifier = (node: ts.Node | undefined) => {
      if (node && ts.isStringLiteralLike(node) && CHORD.test(node.text)) problems.add(node.text);
    };
    const visit = (node: ts.Node): void => {
      if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node)) checkSpecifier(node.moduleSpecifier);
      else if (ts.isImportTypeNode(node) && ts.isLiteralTypeNode(node.argument)) checkSpecifier(node.argument.literal);
      else if (ts.isImportEqualsDeclaration(node) && ts.isExternalModuleReference(node.moduleReference))
        checkSpecifier(node.moduleReference.expression);
      else if (
        ts.isCallExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ImportKeyword ||
          (ts.isIdentifier(node.expression) && node.expression.text === 'require'))
      )
        checkSpecifier(node.arguments[0]);
      ts.forEachChild(node, visit);
    };
    visit(ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true));
    return problems.size
      ? `${[...problems].join(', ')} is imported. Use @agimon-ai/po-contract (context, json, delta, sqlite, env) or @agimon-ai/po-transport instead.`
      : null;
  },
};
