// sync: vibe-lint RuleDefinition.check returns string | null and cannot await filesystem reads.
import * as fs from 'node:fs';
import * as path from 'node:path';

import type { SyncRuleDefinition as RuleDefinition } from '@agimon-ai/po-lint';
import ts from 'typescript';

import defaultAllowlist from './noRawConsoleAllowlist.json' with { type: 'json' };

export interface NoRawConsoleAllowlist {
  readonly permanentExemptGlobs: readonly string[];
  readonly shrinkOnly: Readonly<Record<string, number>>;
}

export const noRawConsoleAllowlist: NoRawConsoleAllowlist = defaultAllowlist;

const SOURCE_FILE_PATTERN = /\.[cm]?[jt]sx?$/u;
const DECLARATION_FILE_PATTERN = /\.d\.(?:cts|mts|ts)$/u;
const RUNTIME_SRC_PATTERN = /(?:^|\/)src\//u;
const GLOBAL_CONSOLE_HOSTS = new Set(['globalThis', 'window', 'self']);

function normalizePath(filePath: string): string {
  return filePath.replaceAll('\\', '/');
}

function globToRegExp(glob: string): RegExp {
  const normalized = normalizePath(glob);
  let pattern = '^';
  let i = 0;
  while (i < normalized.length) {
    const ch = normalized[i]!;
    if (ch === '*') {
      if (normalized[i + 1] === '*') {
        if (normalized[i + 2] === '/') {
          pattern += '(?:.*/)?';
          i += 3;
          continue;
        }
        pattern += '.*';
        i += 2;
        continue;
      }
      pattern += '[^/]*';
      i += 1;
      continue;
    }
    if (ch === '?') {
      pattern += '[^/]';
      i += 1;
      continue;
    }
    pattern += ch.replace(/[.+^$()|[\]{}\\]/gu, '\\$&');
    i += 1;
  }
  pattern += '$';
  return new RegExp(pattern, 'u');
}

export function isPermanentExemptPath(
  filePath: string,
  globs: readonly string[] = noRawConsoleAllowlist.permanentExemptGlobs,
): boolean {
  const normalized = normalizePath(filePath);
  for (const glob of globs) {
    const re = globToRegExp(glob);
    if (re.test(normalized)) return true;
    // Allow repo-relative exact paths to match absolute paths too.
    if (!glob.includes('*') && !glob.includes('?') && normalized.endsWith('/' + normalizePath(glob))) return true;
  }
  return false;
}

function findShrinkOnlyEntry(
  filePath: string,
  relativePath: string,
  shrinkOnly: Readonly<Record<string, number>>,
): readonly [string, number] | undefined {
  const normalizedFull = normalizePath(filePath);
  const normalizedRel = normalizePath(relativePath);
  for (const [key, count] of Object.entries(shrinkOnly)) {
    const normalizedKey = normalizePath(key);
    if (
      normalizedRel === normalizedKey ||
      normalizedFull === normalizedKey ||
      normalizedFull.endsWith('/' + normalizedKey)
    ) {
      return [key, count] as const;
    }
  }
  return undefined;
}

function isConsoleTarget(expr: ts.Expression): boolean {
  if (ts.isIdentifier(expr) && expr.text === 'console') return true;
  if (
    ts.isPropertyAccessExpression(expr) &&
    ts.isIdentifier(expr.expression) &&
    GLOBAL_CONSOLE_HOSTS.has(expr.expression.text) &&
    expr.name.text === 'console'
  ) {
    return true;
  }
  return false;
}

function scriptKindFor(filePath: string): ts.ScriptKind {
  if (filePath.endsWith('.tsx')) return ts.ScriptKind.TSX;
  if (filePath.endsWith('.jsx')) return ts.ScriptKind.JSX;
  if (filePath.endsWith('.js') || filePath.endsWith('.mjs') || filePath.endsWith('.cjs')) return ts.ScriptKind.JS;
  return ts.ScriptKind.TS;
}

export function countRawConsoleCalls(filePath: string, text: string): { count: number; lines: number[] } {
  const sourceFile = ts.createSourceFile(filePath, text, ts.ScriptTarget.Latest, true, scriptKindFor(filePath));
  const lines: number[] = [];
  const visit = (node: ts.Node): void => {
    if (ts.isCallExpression(node)) {
      const callee = node.expression;
      const isConsoleCall =
        (ts.isPropertyAccessExpression(callee) || ts.isElementAccessExpression(callee)) &&
        isConsoleTarget(callee.expression);
      if (isConsoleCall) {
        const { line } = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile));
        lines.push(line + 1);
      }
    }
    ts.forEachChild(node, visit);
  };
  visit(sourceFile);
  return { count: lines.length, lines };
}

function formatLines(lines: readonly number[]): string {
  const preview = lines.slice(0, 6).join(', ');
  return lines.length > 6 ? `${preview}, +${lines.length - 6} more` : preview;
}

export function createNoRawConsole(allowlist: NoRawConsoleAllowlist = noRawConsoleAllowlist): RuleDefinition {
  return {
    preflight: true,
    rule: 'Runtime sources use PoLogger or Effect.log* instead of raw console.* calls',
    rationale:
      'Raw console.* bypasses minimum log level filtering, structured telemetry, and stderr/stdout discipline. Existing call sites are tracked in a shrink-only ratchet until drained.',
    check(filePath, configRoot) {
      const normalizedFull = normalizePath(filePath);
      const relative = normalizePath(path.relative(configRoot, filePath));
      if (!SOURCE_FILE_PATTERN.test(normalizedFull) || DECLARATION_FILE_PATTERN.test(normalizedFull)) return null;
      if (!RUNTIME_SRC_PATTERN.test(relative) && !RUNTIME_SRC_PATTERN.test(normalizedFull)) return null;
      if (
        isPermanentExemptPath(relative, allowlist.permanentExemptGlobs) ||
        isPermanentExemptPath(normalizedFull, allowlist.permanentExemptGlobs)
      ) {
        return null;
      }
      if (!fs.existsSync(filePath)) return null;
      const text = fs.readFileSync(filePath, 'utf8');
      const { count, lines } = countRawConsoleCalls(filePath, text);
      const shrinkEntry = findShrinkOnlyEntry(normalizedFull, relative, allowlist.shrinkOnly);
      if (shrinkEntry) {
        const [entryKey, allowed] = shrinkEntry;
        if (count === 0) {
          return `${entryKey} no longer uses raw console.*. Remove it from noRawConsoleAllowlist.json so it cannot regress.`;
        }
        if (count > allowed) {
          return `Raw console.* count regressed in ${entryKey}: found ${count}, allowlist budget is ${allowed} (lines: ${formatLines(lines)}). Use PoLogger or Effect.log* instead.`;
        }
        return null;
      }
      if (count === 0) return null;
      return `Found ${count} raw console.* call(s) (lines: ${formatLines(lines)}). Use PoLogger or Effect.log* instead of raw console.*.`;
    },
  };
}

export const noRawConsole: RuleDefinition = createNoRawConsole();
