import type { GlobRule } from './type';

export type { GlobRule } from './type';

const REGEXP_SPECIAL = /[.*+?^${}()|[\]\\]/u;

/**
 * Compile one gitignore style line, the dialect ripgrep reads for ignore files and for `--glob`: `*` and `?` stop at
 * `/`, `**` spans directories, `[a-z]` and `[!a-z]` are classes, `{a,b}` alternates and a backslash escapes. A line
 * with a `/` before its end is anchored to its directory; any other matches a name at any depth.
 */
export function compileGlobRule(line: string): GlobRule | undefined {
  let pattern = trimTrailingSpaces(line);
  if (pattern === '' || pattern.startsWith('#')) return undefined;

  let negated = false;
  if (pattern.startsWith('!')) {
    negated = true;
    pattern = pattern.slice(1);
  } else if (pattern.startsWith('\\!') || pattern.startsWith('\\#')) {
    pattern = pattern.slice(1);
  }

  let directoryOnly = false;
  if (pattern.endsWith('/') && !pattern.endsWith('\\/')) {
    directoryOnly = true;
    pattern = pattern.slice(0, -1);
  }
  const anchored = pattern.includes('/');
  if (pattern.startsWith('/')) pattern = pattern.slice(1);
  if (pattern === '') return undefined;

  const expression = new RegExp(`^${anchored ? '' : '(?:.*/)?'}${translate(pattern)}$`, 'u');
  return { negated, directoryOnly, matches: (relativePath) => expression.test(relativePath) };
}

/** Trailing spaces are dropped unless a backslash escapes the last one. */
function trimTrailingSpaces(line: string): string {
  let end = line.length;
  while (end > 0 && line[end - 1] === ' ' && line[end - 2] !== '\\') end -= 1;
  return line.slice(0, end);
}

function escapeLiteral(character: string): string {
  return REGEXP_SPECIAL.test(character) ? `\\${character}` : character;
}

function translate(glob: string): string {
  let output = '';
  for (let index = 0; index < glob.length; index += 1) {
    const character = glob[index] ?? '';
    if (character === '\\') {
      const next = glob[index + 1];
      output += escapeLiteral(next ?? '\\');
      if (next !== undefined) index += 1;
    } else if (character === '*') {
      const double = glob[index + 1] === '*';
      const atStart = index === 0 || glob[index - 1] === '/';
      if (double && atStart && glob[index + 2] === '/') {
        output += '(?:.*/)?';
        index += 2;
      } else if (double && atStart && index + 2 === glob.length) {
        output += '.*';
        index += 1;
      } else {
        output += '[^/]*';
        if (double) index += 1;
      }
    } else if (character === '?') {
      output += '[^/]';
    } else if (character === '[') {
      const end = classEnd(glob, index);
      if (end === -1) {
        output += '\\[';
      } else {
        output += translateClass(glob.slice(index + 1, end));
        index = end;
      }
    } else if (character === '{') {
      const end = braceEnd(glob, index);
      if (end === -1) {
        output += '\\{';
      } else {
        output += `(?:${splitAlternatives(glob.slice(index + 1, end))
          .map(translate)
          .join('|')})`;
        index = end;
      }
    } else {
      output += escapeLiteral(character);
    }
  }
  return output;
}

/** The index of the `]` closing the class that opens at `start`, or -1. A `]` first in the class is a member. */
function classEnd(glob: string, start: number): number {
  let index = start + 1;
  if (glob[index] === '!' || glob[index] === '^') index += 1;
  if (glob[index] === ']') index += 1;
  for (; index < glob.length; index += 1) {
    if (glob[index] === '\\') index += 1;
    else if (glob[index] === ']') return index;
  }
  return -1;
}

function translateClass(body: string): string {
  const negated = body.startsWith('!') || body.startsWith('^');
  const members = (negated ? body.slice(1) : body).replace(/[\\\]^[]/gu, (match) =>
    match === '\\' ? '' : `\\${match}`,
  );
  return `[${negated ? '^/' : ''}${members}]`;
}

/** The index of the `}` closing the brace group that opens at `start`, or -1. */
function braceEnd(glob: string, start: number): number {
  let depth = 0;
  for (let index = start; index < glob.length; index += 1) {
    const character = glob[index];
    if (character === '\\') index += 1;
    else if (character === '{') depth += 1;
    else if (character === '}' && --depth === 0) return index;
  }
  return -1;
}

function splitAlternatives(body: string): string[] {
  const parts: string[] = [];
  let depth = 0;
  let current = '';
  for (let index = 0; index < body.length; index += 1) {
    const character = body[index] ?? '';
    if (character === '\\') {
      current += character + (body[index + 1] ?? '');
      index += 1;
    } else if (character === ',' && depth === 0) {
      parts.push(current);
      current = '';
    } else {
      if (character === '{') depth += 1;
      else if (character === '}') depth -= 1;
      current += character;
    }
  }
  parts.push(current);
  return parts;
}
