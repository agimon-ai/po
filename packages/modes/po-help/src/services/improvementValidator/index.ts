import { layerFromText, parsePoConfig } from '@agimon-ai/po-config';
import { PO_IMPROVEMENT_TARGETS, type PoImprovementTarget } from '@agimon-ai/po-core/help';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';

import type { ImprovementLocation } from './type';

/** Diffs must fit the approval card's 64 KB content ceiling with room for the rest of the card. */
export const IMPROVEMENT_DIFF_LIMIT_BYTES = 60 * 1024;
/** Proposed files larger than this are refused before any diff is computed. */
export const IMPROVEMENT_CONTENT_LIMIT_BYTES = 256 * 1024;
/** Above this many LCS cells the diff falls back to replacing the whole file. */
const LCS_CELL_LIMIT = 4_000_000;
const CONTEXT_LINES = 3;

const FIXED: Partial<Record<PoImprovementTarget, string>> = {
  config: '.po/config.yaml',
  domains: '.po/domains.yaml',
  presets: '.po/presets.yaml',
};

/** Path rules for targets without an owning po-config writer; they never overlap. */
const FS_RULES: Partial<Record<PoImprovementTarget, { readonly test: RegExp; readonly hint: string }>> = {
  'lint-rules': { test: /^\.po\/lint\/.+\.(?:ya?ml|json|md)$/u, hint: '.po/lint/**/*.{yaml,yml,json,md}' },
  'review-rules': { test: /^\.po\/review\/.+\.(?:ya?ml|json|md)$/u, hint: '.po/review/**/*.{yaml,yml,json,md}' },
  'mcp-config': { test: /^(?:\.po\/(?:.+\/)?)?\.mcp\.json$/u, hint: '.mcp.json or .po/**/.mcp.json' },
  'model-guidance': { test: /^(?:AGENTS|CLAUDE)\.md$/u, hint: 'AGENTS.md or CLAUDE.md at the config root' },
  skill: { test: /^\.po\/(?:.+\/)?skills\/[^/]+\/SKILL\.md$/u, hint: '.po/**/skills/<name>/SKILL.md' },
  'prompt-template': { test: /^\.po\/agent\/prompts\/.+\.md$/u, hint: '.po/agent/prompts/**/*.md' },
};

const encoder = new TextEncoder();
export const byteLength = (text: string): number => encoder.encode(text).length;

/** Resolves a target and path to a confined location, or throws why it is refused. Nothing is read. */
export function resolveImprovementLocation(target: unknown, path: unknown): ImprovementLocation {
  if (target === 'profiles' || target === 'profile')
    throw new Error('Profiles are changed through profileAdmin, not selfImprove.propose.');
  if (!PO_IMPROVEMENT_TARGETS.includes(target as PoImprovementTarget))
    throw new Error(`Unknown target '${String(target)}'. Allowed: ${PO_IMPROVEMENT_TARGETS.join(', ')}.`);
  const known = target as PoImprovementTarget;
  const fixed = FIXED[known];
  if (fixed !== undefined) {
    if (path !== undefined && path !== fixed) throw new Error(`Target '${known}' always writes ${fixed}.`);
    return { target: known, path: fixed, writer: 'po-config' };
  }
  if (typeof path !== 'string' || path.length === 0) throw new Error(`Target '${known}' needs a path.`);
  if (
    path.startsWith('/') ||
    /^[A-Za-z]:/u.test(path) ||
    /[\\\0]/u.test(path) ||
    path.split('/').some((part) => part === '' || part === '.' || part === '..')
  )
    throw new Error(`Path '${path}' must be relative to the config root, without '.', '..' or empty segments.`);
  if (/^\.po\/profiles\.yaml$|^\.po\/agents\//u.test(path))
    throw new Error('Profiles are changed through profileAdmin, not selfImprove.propose.');
  const rule = FS_RULES[known]!;
  if (!rule.test.test(path)) throw new Error(`Target '${known}' only writes ${rule.hint}.`);
  return { target: known, path, writer: 'fs' };
}

/**
 * Checks the proposed bytes parse as their target expects, before any card is created. config is validated
 * against the full Po config schema; YAML and JSON files must parse.
 */
export function validateImprovementContent(location: ImprovementLocation, content: unknown): string {
  if (typeof content !== 'string') throw new Error('content must be the whole proposed file as a string.');
  if (byteLength(content) > IMPROVEMENT_CONTENT_LIMIT_BYTES)
    throw new Error(`The proposed file is over ${String(IMPROVEMENT_CONTENT_LIMIT_BYTES / 1024)} KB.`);
  try {
    if (location.target === 'config') parsePoConfig(content, location.path);
    else if (/\.ya?ml$/u.test(location.path)) layerFromText(location.path, content);
    else if (location.path.endsWith('.json')) JSON.parse(content);
  } catch (error) {
    throw new Error(
      `The proposed ${location.path} is invalid: ${error instanceof Error ? error.message : String(error)}`,
      { cause: error },
    );
  }
  return content;
}

/** sha256 of a file's bytes, empty when it does not exist: `PoConfigLayer.hash` for YAML, the same digest otherwise. */
export function fileHash(path: string, text: string | undefined): string {
  if (text === undefined) return '';
  if (!/\.ya?ml$/u.test(path)) return sha256(text);
  try {
    return layerFromText(path, text).hash;
  } catch {
    // A file already broken on disk still has bytes to pin; the layer hash is sha256 of the same bytes.
    return sha256(text);
  }
}

const SECRET_KEY = /(token|secret|password|passwd|api[_-]?key|authorization|bearer|client[_-]?secret|cookie)/iu;

/** Replaces literal secret values with [redacted]; ${VAR} references stay visible. */
export function redactSecrets(text: string): string {
  return text
    .split('\n')
    .map((line) => {
      if (!SECRET_KEY.test(line)) return line;
      return line.replace(
        /((?:"[^"]*"|'[^']*'|[\w.-]+)\s*[:=]\s*)("(?:[^"\\]|\\.)*"|'[^']*'|[^\s,}#]+)/gu,
        (match, key: string, value: string) => {
          if (!SECRET_KEY.test(key)) return match;
          const bare = value.replace(/^["']|["']$/gu, '');
          if (/^\$\{[A-Z_][A-Z0-9_]*\}$/u.test(bare) || bare === '') return match;
          return `${key}"[redacted]"`;
        },
      );
    })
    .join('\n');
}

function splitLines(text: string | undefined): string[] {
  if (text === undefined || text === '') return [];
  const lines = text.split('\n');
  if (lines.at(-1) === '') lines.pop();
  return lines;
}

/** A line-based unified diff from before to after, with three lines of context per hunk. */
export function unifiedDiff(path: string, before: string | undefined, after: string | undefined): string {
  const a = splitLines(before);
  const b = splitLines(after);
  const ops: { kind: ' ' | '-' | '+'; line: string }[] = [];
  if (a.length * b.length > LCS_CELL_LIMIT) {
    for (const line of a) ops.push({ kind: '-', line });
    for (const line of b) ops.push({ kind: '+', line });
  } else {
    const width = b.length + 1;
    const table = new Uint32Array((a.length + 1) * width);
    for (let i = a.length - 1; i >= 0; i--)
      for (let j = b.length - 1; j >= 0; j--)
        table[i * width + j] =
          a[i] === b[j]
            ? table[(i + 1) * width + j + 1]! + 1
            : Math.max(table[(i + 1) * width + j]!, table[i * width + j + 1]!);
    let i = 0;
    let j = 0;
    while (i < a.length || j < b.length) {
      if (i < a.length && j < b.length && a[i] === b[j]) {
        ops.push({ kind: ' ', line: a[i]! });
        i++;
        j++;
      } else if (i < a.length && (j >= b.length || table[(i + 1) * width + j]! >= table[i * width + j + 1]!)) {
        ops.push({ kind: '-', line: a[i]! });
        i++;
      } else {
        ops.push({ kind: '+', line: b[j]! });
        j++;
      }
    }
  }
  const header = [
    `--- ${before === undefined ? '/dev/null' : `a/${path}`}`,
    `+++ ${after === undefined ? '/dev/null' : `b/${path}`}`,
  ];
  const hunks: string[] = [];
  let index = 0;
  while (index < ops.length) {
    if (ops[index]!.kind === ' ') {
      index++;
      continue;
    }
    let start = Math.max(0, index - CONTEXT_LINES);
    let end = index;
    // Extend while the next change is within twice the context.
    for (;;) {
      while (end < ops.length && ops[end]!.kind !== ' ') end++;
      let next = end;
      while (next < ops.length && ops[next]!.kind === ' ') next++;
      if (next < ops.length && next - end <= CONTEXT_LINES * 2) end = next;
      else break;
    }
    const stop = Math.min(ops.length, end + CONTEXT_LINES);
    let oldStart = 1;
    let newStart = 1;
    for (let k = 0; k < start; k++) {
      if (ops[k]!.kind !== '+') oldStart++;
      if (ops[k]!.kind !== '-') newStart++;
    }
    const slice = ops.slice(start, stop);
    const oldCount = slice.filter((op) => op.kind !== '+').length;
    const newCount = slice.filter((op) => op.kind !== '-').length;
    hunks.push(
      `@@ -${String(oldCount ? oldStart : oldStart - 1)},${String(oldCount)} +${String(newCount ? newStart : newStart - 1)},${String(newCount)} @@`,
      ...slice.map((op) => `${op.kind}${op.line}`),
    );
    start = stop;
    index = stop;
  }
  return hunks.length ? [...header, ...hunks].join('\n') + '\n' : '';
}

/** The redacted diff an owner sees, or a throw when it would not fit the approval card. */
export function boundedDiff(
  location: ImprovementLocation,
  before: string | undefined,
  after: string | undefined,
): string {
  const redact = location.target === 'mcp-config' ? redactSecrets : (text: string) => text;
  const diff = unifiedDiff(
    location.path,
    before === undefined ? undefined : redact(before),
    after === undefined ? undefined : redact(after),
  );
  if (diff === '') throw new Error(`The proposal does not change ${location.path}.`);
  if (byteLength(diff) > IMPROVEMENT_DIFF_LIMIT_BYTES)
    throw new Error(
      `The diff for ${location.path} is over ${String(IMPROVEMENT_DIFF_LIMIT_BYTES / 1024)} KB; split it into smaller proposals.`,
    );
  return diff;
}
