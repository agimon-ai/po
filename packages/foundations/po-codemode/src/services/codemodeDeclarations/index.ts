import type { DeclarationBlock, DeclarationSource, MemberRanges, PoCodemodeMember } from './type';

export type { PoCodemodeMember } from './type';

const CLOSER: Readonly<Record<string, string>> = { '{': '}', '(': ')', '[': ']', '<': '>' };
const KEY = /(?:readonly\s+)?(?:([A-Za-z_$][\w$]*)|"([^"]*)"|'([^']*)')\s*\??\s*/uy;
// A line starting with one of these continues the member above it.
const CONTINUATION = /\s*(?:[|&=.?:]|extends\b)/uy;

/** Index just past the comment or string literal starting at `index`, or `index` when none starts there. */
function skipLiteral(text: string, index: number): number {
  const char = text[index];
  if (char === '/' && text[index + 1] === '*') {
    const end = text.indexOf('*/', index + 2);
    return end < 0 ? text.length : end + 2;
  }
  if (char === '/' && text[index + 1] === '/') {
    const end = text.indexOf('\n', index);
    return end < 0 ? text.length : end;
  }
  if (char === '"' || char === "'" || char === '`') {
    let cursor = index + 1;
    while (cursor < text.length && text[cursor] !== char) cursor += text[cursor] === '\\' ? 2 : 1;
    return cursor + 1;
  }
  return index;
}

/**
 * Walks brackets from `start`, never reading the `>` of `=>` as an angle. Returns the index where `stop` holds
 * at depth zero, or `limit`.
 */
function scan(text: string, start: number, limit: number, stop: (index: number, depth: number) => boolean): number {
  const stack: string[] = [];
  let index = start;
  while (index < limit) {
    const skipped = skipLiteral(text, index);
    if (skipped !== index) {
      index = skipped;
      continue;
    }
    const char = text[index] ?? '';
    const closer = CLOSER[char];
    if (closer) stack.push(closer);
    else if (char === stack.at(-1) && !(char === '>' && text[index - 1] === '=')) stack.pop();
    if (stop(index, stack.length)) return index;
    index += 1;
  }
  return limit;
}

/** Index of the bracket that closes the one at `open`. */
const closing = (text: string, open: number): number => scan(text, open, text.length, (_index, depth) => depth === 0);

/** Index where the member starting at `start` ends: a `;` or `,`, or a line break no continuation follows. */
function memberEnd(text: string, start: number, limit: number): number {
  return scan(text, start, limit, (index, depth) => {
    if (depth > 0) return false;
    const char = text[index];
    if (char === ';' || char === ',') return true;
    if (char !== '\n') return false;
    CONTINUATION.lastIndex = index + 1;
    return !CONTINUATION.test(text);
  });
}

const skipSpace = (text: string, index: number): number => {
  let cursor = index;
  while (/\s/u.test(text[cursor] ?? '')) cursor += 1;
  return cursor;
};

/** Whether the type at `index` is a function type, such as `(x) => y` or `<T>(x: T) => T`. */
function functionType(text: string, index: number): boolean {
  let cursor = index;
  if (text[cursor] === '<') cursor = skipSpace(text, closing(text, cursor) + 1);
  if (text[cursor] !== '(') return false;
  return text.startsWith('=>', skipSpace(text, closing(text, cursor) + 1));
}

/** The doc's first sentence, joined across wrapped lines and stopping at a blank line or a tag. */
function firstSentence(doc: string): string {
  const words: string[] = [];
  for (const line of doc.split('\n')) {
    const trimmed = line.replace(/^\s*\*?\s?/u, '').trim();
    if (!trimmed || trimmed.startsWith('@')) {
      if (words.length) break;
      continue;
    }
    words.push(trimmed);
  }
  const paragraph = words.join(' ');
  return /^.*?[.!?](?=\s|$)/u.exec(paragraph)?.[0] ?? paragraph;
}

/** Reads the members of the object type between the braces at `open` and `close`. */
function readBody(
  text: string,
  open: number,
  close: number,
  prefix: string,
  members: PoCodemodeMember[],
  ranges: MemberRanges,
): void {
  let index = open + 1;
  let doc = '';
  let docStart = -1;
  while (index < close) {
    const char = text[index] ?? '';
    if (/[\s;,]/u.test(char)) {
      index += 1;
      continue;
    }
    if (char === '/') {
      const end = skipLiteral(text, index);
      if (end !== index) {
        if (text.startsWith('/**', index)) {
          doc = text.slice(index + 3, end - 2);
          docStart = index;
        }
        index = end;
        continue;
      }
    }
    const end = memberEnd(text, index, close);
    KEY.lastIndex = index;
    const key = KEY.exec(text);
    // Index and call signatures have no name, so they are not members.
    if (key && KEY.lastIndex <= end) {
      const path = `${prefix}${key[1] ?? key[2] ?? key[3]}`;
      const after = KEY.lastIndex;
      const signature = text.slice(index, end).replace(/\s+/gu, ' ').trim();
      const summary = firstSentence(doc);
      const spans = ranges.get(path) ?? [];
      spans.push([docStart >= 0 ? docStart : index, Math.min(end + 1, close)]);
      ranges.set(path, spans);
      if (text[after] === '(' || text[after] === '<') {
        members.push({ path, summary, signature, callable: true });
      } else if (text[after] === ':') {
        const type = skipSpace(text, after + 1);
        const objectEnd = text[type] === '{' ? closing(text, type) : -1;
        // Only a plain object type is a nested namespace; unions, arrays and intersections are values.
        const nested = objectEnd >= 0 && skipSpace(text, objectEnd + 1) >= end;
        members.push({ path, summary, signature, callable: !nested && functionType(text, type) });
        if (nested) readBody(text, type, objectEnd, `${path}.`, members, ranges);
      }
    }
    doc = '';
    docStart = -1;
    index = end + 1;
  }
}

const HEAD = /(?:export\s+)?(?:declare\s+)?(namespace|interface|type|const)\s+([\w$]+)\s*/uy;
const IDENTIFIER = /[A-Za-z_$][\w$]*(?:\.[A-Za-z_$][\w$]*)*/uy;

/** Walk declaration boundaries rather than matching examples in comments or object fields. */
function blocks(text: string, start = 0, limit = text.length, scope = ''): DeclarationBlock[] {
  const result: DeclarationBlock[] = [];
  let docStart = -1;
  while (start < limit) {
    const skipped = skipLiteral(text, start);
    HEAD.lastIndex = start;
    const head = skipped === start && HEAD.exec(text);
    if (!head) {
      if (text.startsWith('/**', start)) docStart = start;
      else if (text[start]?.trim()) docStart = -1;
      start = Math.max(skipped, start + 1);
      continue;
    }
    const kind = head[1] ?? '';
    const name = scope + head[2];
    const braced = kind === 'namespace' || kind === 'interface';
    const marker = braced ? '{' : kind === 'type' ? '=' : ':';
    const separator = scan(text, HEAD.lastIndex, limit, (i, depth) => text[i] === marker && depth === (braced ? 1 : 0));
    if (separator === limit) break;
    const body = braced ? separator : skipSpace(text, separator + 1);
    let end = braced ? closing(text, body) + 1 : memberEnd(text, body, limit);
    if (kind === 'namespace') result.push(...blocks(text, body + 1, end - 1, name + '.'));
    else {
      if (text[end] === ';') end++;
      result.push({ name, scope, kind, start, docStart: docStart < 0 ? start : docStart, body, end });
    }
    docStart = -1;
    start = end;
  }
  return result;
}

function parse(source: DeclarationSource) {
  const { name, declarations: text } = source;
  const declarations = blocks(text);
  const types = new Map<string, DeclarationBlock[]>();
  const members: PoCodemodeMember[] = [];
  const ranges: MemberRanges = new Map();
  for (const block of declarations) {
    if (block.kind !== 'const') types.set(block.name, [...(types.get(block.name) ?? []), block]);
  }
  const visited = new Set<DeclarationBlock>();
  function read(block: DeclarationBlock) {
    if (visited.has(block)) return;
    visited.add(block);
    if (text[block.body] === '{') {
      readBody(text, block.body, closing(text, block.body), '', members, ranges);
      return;
    }
    IDENTIFIER.lastIndex = block.body;
    const alias = IDENTIFIER.exec(text)?.[0];
    if (alias) for (const target of types.get(block.scope + alias) ?? types.get(alias) ?? []) read(target);
  }
  for (const block of declarations) if (block.kind === 'const' && block.name === name) read(block);
  for (const member of members) Object.freeze(member);
  Object.freeze(members);
  return { name, text, declarations, types, members, ranges };
}

const parsed = new WeakMap<DeclarationSource, ReturnType<typeof parse>>();
function declarationIndex(source: DeclarationSource) {
  const cached = parsed.get(source);
  if (cached?.name === source.name && cached.text === source.declarations) return cached;
  const index = parse(source);
  parsed.set(source, index);
  return index;
}

export function readCodemodeMembers(namespace: DeclarationSource): PoCodemodeMember[] {
  return declarationIndex(namespace).members;
}

/** Generic bindings belong to the declaration, not the namespace's named type table. */
function parameters(text: string): Set<string> {
  const names = new Set<string>();
  const open = /^(?:(?:export|declare)\s+)*(?:(?:interface|type)\s+)?[\w$]+\s*(?::\s*)?</u.exec(text)?.[0].length;
  if (!open) return names;
  const end = closing(text, open - 1);
  for (let i = open; i < end; i = scan(text, i, end, (j, depth) => !depth && text[j] === ',') + 1) {
    IDENTIFIER.lastIndex = skipSpace(text, i);
    const name = IDENTIFIER.exec(text)?.[0];
    if (name) names.add(name);
  }
  return names;
}

function referenced(index: ReturnType<typeof parse>, signatures: readonly string[]) {
  const found = new Set<DeclarationBlock>();
  function visit(signature: string, scope: string) {
    const local = parameters(signature);
    const memberName = scope === '' && /^([\w$]+)\s*</u.exec(signature)?.[1];
    scan(signature, 0, signature.length, (i) => {
      if (/[\w$.]/u.test(signature[i - 1] ?? '')) return false;
      IDENTIFIER.lastIndex = i;
      const name = IDENTIFIER.exec(signature)?.[0];
      if (!name || local.has(name) || (i === 0 && memberName === name)) return false;
      const targets = index.types.get(scope + name) ?? index.types.get(name);
      if (!targets) return false;
      const next = skipSpace(signature, IDENTIFIER.lastIndex);
      if (signature[next] === '(' || signature[skipSpace(signature, next + Number(signature[next] === '?'))] === ':')
        return false;
      for (const target of targets) {
        if (found.has(target)) continue;
        found.add(target);
        visit(index.text.slice(target.start, target.end), target.scope);
      }
      return false;
    });
  }
  for (const signature of signatures) visit(signature, '');
  return found;
}

/** Complete, source-ordered definitions from this projected namespace only. */
export function resolveCodemodeTypes(namespace: DeclarationSource, members: readonly PoCodemodeMember[]): string[] {
  const index = declarationIndex(namespace);
  const found = referenced(
    index,
    members.map((member) => member.signature),
  );
  return index.declarations
    .filter((block) => found.has(block))
    .map((block) => {
      const definition = index.text.slice(block.start, block.end);
      return block.scope ? 'declare namespace ' + block.scope.slice(0, -1) + ' {\n' + definition + '\n}' : definition;
    });
}

/**
 * Removes member paths (and their doc comments) from a namespace's declarations, so `discover` never advertises a
 * member the run will not bind. A nested object whose every member is removed is removed too.
 */
export function stripCodemodeMembers(namespace: DeclarationSource, paths: readonly string[]): string {
  if (paths.length === 0) return namespace.declarations;
  const { members, ranges } = declarationIndex(namespace);
  const drop = new Set(paths);
  const covered = (path: string) => [...drop].some((root) => path === root || path.startsWith(`${root}.`));
  // Deepest first, so an emptied parent is found after its children.
  for (const member of [...members].sort((a, b) => b.path.split('.').length - a.path.split('.').length)) {
    const children = members.filter((child) => child.path.startsWith(`${member.path}.`));
    if (children.length > 0 && children.every((child) => covered(child.path))) drop.add(member.path);
  }
  const removed = [...drop]
    .filter((path) => !path.includes('.') || !covered(path.slice(0, path.lastIndexOf('.'))))
    .flatMap((path) => ranges.get(path) ?? [])
    .sort((a, b) => b[0] - a[0]);
  let text = namespace.declarations;
  for (const [start, end] of removed) text = text.slice(0, start) + text.slice(end);
  if (!removed.length) return text;
  // Re-index after stripping: a visible parent or API alias used to include the hidden signatures.
  const projected = parse({ name: namespace.name, declarations: text });
  const roots = projected.declarations.filter((block) => block.kind === 'const');
  const keep = referenced(
    projected,
    roots.map((block) => text.slice(block.start, block.end)),
  );
  for (const block of projected.declarations.reverse()) {
    if (block.kind !== 'const' && !keep.has(block)) text = text.slice(0, block.docStart) + text.slice(block.end);
  }
  return text;
}
