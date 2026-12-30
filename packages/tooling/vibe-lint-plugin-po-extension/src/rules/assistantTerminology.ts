// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

const RULE_ID = 'po-assistant-terminology';
const BOT_WORD = /\bbots?\b/iu;
const ZH_BOT_WORD = /机器人/u;
const IGNORE_DIRECTIVE = new RegExp(`${RULE_ID}:\\s*ignore\\s+-\\s*\\S`, 'u');
const PACKAGE_MANIFEST = /(?:^|\/)(?:packages|layers|internal\/apps\/cloud\/packages)\/.+\/package\.json$/u;
const SOURCE_FILE = /\/src\/.+\.tsx?$/u;
const SKIPPED_SOURCE = /(?:\.d\.ts|\.(?:test|spec|stories)\.tsx?)$|\/(?:tests?|__tests__|node_modules|dist)\//u;
const MAX_FINDINGS = 10;

function normalize(filePath: string): string {
  return filePath.replaceAll('\\', '/');
}

/** Like no-untranslated-jsx, an exception applies to its comment's line and the following line. */
function ignoredLines(text: string): Set<number> {
  const lines = new Set<number>();
  if (!text.includes(`${RULE_ID}:`)) return lines;
  text.split(/\r?\n/u).forEach((line, index) => {
    if (!IGNORE_DIRECTIVE.test(line)) return;
    lines.add(index);
    lines.add(index + 1);
  });
  return lines;
}

function snippet(text: string): string {
  return JSON.stringify(text.replace(/\s+/gu, ' ').trim().slice(0, 80));
}

function sourceFindings(filePath: string, text: string): string[] {
  // A .ts file parsed as TSX turns `<T>` casts and generic calls into JSX text, which reads code as copy.
  const kind = filePath.endsWith('.tsx') ? ts.ScriptKind.TSX : ts.ScriptKind.TS;
  const sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, kind);
  const ignored = ignoredLines(text);
  const findings: string[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isImportDeclaration(node) || ts.isExportDeclaration(node) || ts.isExternalModuleReference(node)) return;
    const copy =
      ts.isStringLiteralLike(node) ||
      ts.isJsxText(node) ||
      ts.isTemplateHead(node) ||
      ts.isTemplateMiddle(node) ||
      ts.isTemplateTail(node)
        ? node.text
        : undefined;
    if (copy !== undefined && (BOT_WORD.test(copy) || ZH_BOT_WORD.test(copy))) {
      const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line;
      if (!ignored.has(line)) findings.push(`${line + 1}: ${snippet(copy)}`);
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return findings;
}

function textFindings(relative: string, text: string): string[] {
  const ignored = ignoredLines(text);
  const findings: string[] = [];
  text.split(/\r?\n/u).forEach((line, index) => {
    if (!ignored.has(index) && (BOT_WORD.test(line) || ZH_BOT_WORD.test(line)))
      findings.push(`${relative}:${index + 1}: ${snippet(line)}`);
  });
  return findings;
}

function localeFindings(relative: string, text: string, locale: string): string[] {
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
  } catch {
    return [];
  }
  const pattern = locale.toLowerCase().startsWith('zh') ? ZH_BOT_WORD : BOT_WORD;
  const findings: string[] = [];
  const visit = (value: unknown, key: string): void => {
    if (typeof value === 'string') {
      if (pattern.test(value)) findings.push(`${relative} ${key}: ${snippet(value)}`);
    } else if (value && typeof value === 'object') {
      for (const [child, nested] of Object.entries(value)) visit(nested, key ? `${key}.${child}` : child);
    }
  };
  visit(parsed, '');
  return findings;
}

function markdownFiles(directory: string): string[] {
  if (!fs.existsSync(directory)) return [];
  const found: string[] = [];
  const visit = (current: string): void => {
    for (const entry of fs.readdirSync(current, { withFileTypes: true })) {
      const target = path.join(current, entry.name);
      if (entry.isDirectory()) visit(target);
      else if (entry.isFile() && entry.name.endsWith('.md')) found.push(target);
    }
  };
  visit(directory);
  return found.sort();
}

/** Package documents the source check cannot see: prompts, llms.txt, README, description and locale values. */
function packageFindings(manifestPath: string): string[] {
  const root = path.dirname(manifestPath);
  const findings: string[] = [];
  const consider = (file: string, scan: (relative: string, text: string) => string[]): void => {
    if (!fs.existsSync(file)) return;
    const relative = normalize(path.relative(root, file));
    findings.push(...scan(relative, fs.readFileSync(file, 'utf8')));
  };
  consider(manifestPath, (relative, text) => {
    try {
      const description = (JSON.parse(text) as { description?: unknown }).description;
      return typeof description === 'string' && BOT_WORD.test(description)
        ? [`${relative} description: ${snippet(description)}`]
        : [];
    } catch {
      return [];
    }
  });
  consider(path.join(root, 'README.md'), textFindings);
  consider(path.join(root, 'llms.txt'), textFindings);
  for (const file of markdownFiles(path.join(root, 'src', 'prompts'))) consider(file, textFindings);
  const locales = path.join(root, 'locales');
  if (fs.existsSync(locales) && fs.statSync(locales).isDirectory())
    for (const name of fs.readdirSync(locales).sort())
      if (name.endsWith('.json'))
        consider(path.join(locales, name), (relative, text) =>
          localeFindings(relative, text, name.slice(0, -'.json'.length)),
        );
  return findings;
}

function report(findings: string[]): string {
  const shown = findings.slice(0, MAX_FINDINGS).join('; ');
  const more = findings.length > MAX_FINDINGS ? `; and ${findings.length - MAX_FINDINGS} more` : '';
  // po-assistant-terminology: ignore - the rule names the word it rejects.
  return `Use "assistant" / "Assistant" (zh-CN "助手", vi "trợ lý"), not "bot", for Po sessions and agents: ${shown}${more}. Keep a legacy wire or storage value with a "${RULE_ID}: ignore - <reason>" comment on the same or previous line.`;
}

export const assistantTerminology: RuleDefinition = {
  preflight: true,
  // po-assistant-terminology: ignore - the rule names the word it rejects.
  rule: 'Po sessions and agents are called "assistant" in copy, prompts, docs and locale values, never "bot"',
  rationale:
    // po-assistant-terminology: ignore - the rule names the word it rejects.
    'The word "bot" primes models toward passive, less helpful behavior. Source literals, JSX text, package prompts, llms.txt, README, the package description and locale values say "assistant" ("trusted assistant" for autonomous-session authority). Legacy wire and storage ids and external terms keep a local po-assistant-terminology: ignore - <reason> comment.',
  check(filePath) {
    const normalized = normalize(filePath);
    if (normalized.includes('/node_modules/') || !fs.existsSync(filePath)) return null;
    if (PACKAGE_MANIFEST.test(normalized)) {
      const findings = packageFindings(filePath);
      return findings.length ? report(findings) : null;
    }
    if (!SOURCE_FILE.test(normalized) || SKIPPED_SOURCE.test(normalized)) return null;
    const findings = sourceFindings(filePath, fs.readFileSync(filePath, 'utf8'));
    return findings.length ? report(findings) : null;
  },
};
