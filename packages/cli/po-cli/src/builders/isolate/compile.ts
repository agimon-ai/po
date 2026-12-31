import { FS_SYNC_METHOD_NAMES } from '@agimon-ai/po-codemode';
import type { PoIsolateRequest } from '@agimon-ai/po-core/platform';
import MagicString from 'magic-string';
import { parseAst } from 'rolldown/parseAst';
import { transformSync } from 'rolldown/utils';

import { ScriptCompileError } from '../../dataTypes/isolateErrors';
import { GUARD_NAME, IMPORT_NAME } from './names';
import { preflight } from './preflight';

const MAX_SOURCE_CHARS = 1024 * 1024;
const GUARD_CALL = `${GUARD_NAME}();`;
const LOOP_TYPES = new Set(['WhileStatement', 'DoWhileStatement', 'ForStatement', 'ForInStatement', 'ForOfStatement']);
const FUNCTION_TYPES = new Set(['FunctionDeclaration', 'FunctionExpression', 'ArrowFunctionExpression']);
const STATIC_IMPORT_MESSAGE = 'Static import statements are not supported; use await import(...) instead.';
const IMPORT_KEYWORD = 'import';
/**
 * The `node:fs` sync calls a script may make. Code mode's fs is async (po/fs), so each call is awaited where it is
 * made; keep in step with the `*Sync` names of po-codemode's fsModule.
 */
const FS_SYNC_CALLS = new Set<string>(FS_SYNC_METHOD_NAMES);
const BASE64 = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
/** How a body is wrapped: the exec script runs at once, an imported one becomes a function of `args`. */
const WRAPPERS = {
  main: ['(async function __po_main(){', '\n})()'],
  import: ['(async function (args){', '\n})'],
} as const;

export interface AstNode {
  readonly type: string;
  readonly start: number;
  readonly end: number;
  readonly body?: AstNode | readonly AstNode[];
  readonly expression?: boolean;
  readonly [key: string]: unknown;
}

function isNode(value: unknown): value is AstNode {
  return typeof value === 'object' && value !== null && typeof (value as { type?: unknown }).type === 'string';
}

export interface CompiledScript {
  readonly code: string;
  /** 1-based line in the submitted body for a 1-based line of `code`, when known. */
  readonly lineOf: (line: number) => number | undefined;
}

/** The first source line each generated line maps to, from a v3 source map's `mappings`. */
function sourceLines(mappings: string): (number | undefined)[] {
  const lines: (number | undefined)[] = [];
  let sourceLine = 0;
  for (const group of mappings.split(';')) {
    let first: number | undefined;
    for (const segment of group.split(',')) {
      const fields: number[] = [];
      let value = 0;
      let shift = 0;
      for (const char of segment) {
        const digit = BASE64.indexOf(char);
        value += (digit & 31) << shift;
        if (digit & 32) shift += 5;
        else {
          fields.push(value & 1 ? -(value >>> 1) : value >>> 1);
          value = 0;
          shift = 0;
        }
      }
      if (fields.length < 4) continue;
      sourceLine += fields[2] as number;
      first ??= sourceLine + 1;
    }
    lines.push(first);
  }
  return lines;
}

/** The fs sync call a node makes, `fs.readFileSync(...)` or a destructured `readFileSync(...)`, if any. */
function fsSyncName(node: AstNode | undefined): string | undefined {
  if (!node) return undefined;
  const name =
    node.type === 'Identifier'
      ? node.name
      : node.type === 'MemberExpression' && !node.computed && isNode(node.property)
        ? node.property.name
        : undefined;
  return typeof name === 'string' && FS_SYNC_CALLS.has(name) ? name : undefined;
}

/** Whether a function's own body (not a nested function) makes an fs sync call. */
function hasDirectSyncCall(fn: AstNode): boolean {
  const scan = (node: AstNode): boolean => {
    if (node !== fn && FUNCTION_TYPES.has(node.type)) return false;
    if (node.type === 'CallExpression' && fsSyncName(isNode(node.callee) ? node.callee : undefined)) return true;
    return Object.entries(node).some(([key, value]) =>
      key === 'parent'
        ? false
        : Array.isArray(value)
          ? value.some((child) => isNode(child) && scan(child))
          : isNode(value) && scan(value),
    );
  };
  return scan(fn);
}

const ARRAY_ONLY =
  "if (!Array.isArray(a)) throw new TypeError('An fs sync call inside a callback works only on arrays; use a for loop.');";
/** Sequential, awaited versions of array methods, so an fs sync call inside their callback stays in order. */
const ARRAY_HELPERS: Readonly<Record<string, string>> = Object.fromEntries(
  Object.entries({
    map: 'const r = []; for (let i = 0; i < a.length; i++) r.push(await f(a[i], i, a)); return r;',
    flatMap: 'const r = []; for (let i = 0; i < a.length; i++) r.push(await f(a[i], i, a)); return r.flat();',
    forEach: 'for (let i = 0; i < a.length; i++) await f(a[i], i, a);',
    filter: 'const r = []; for (let i = 0; i < a.length; i++) if (await f(a[i], i, a)) r.push(a[i]); return r;',
    some: 'for (let i = 0; i < a.length; i++) if (await f(a[i], i, a)) return true; return false;',
    every: 'for (let i = 0; i < a.length; i++) if (!(await f(a[i], i, a))) return false; return true;',
    find: 'for (let i = 0; i < a.length; i++) if (await f(a[i], i, a)) return a[i]; return undefined;',
    findIndex: 'for (let i = 0; i < a.length; i++) if (await f(a[i], i, a)) return i; return -1;',
  }).map(([name, body]) => [name, `async (a, f) => { ${ARRAY_ONLY} ${body} }`]),
);

/**
 * Rewrites `xs.filter(f => fs.existsSync(f))` and the other ARRAY_HELPERS methods to an awaited sequential helper with
 * an async callback, so fs sync calls inside array callbacks stay non-blocking. Adds no lines, so mappings hold.
 */
function convertArrayCallbacks(code: string, program: AstNode): string {
  const output = new MagicString(code);
  const madeAsync = new Set<AstNode>();
  const visit = (node: AstNode, inAsync: boolean): void => {
    const callee = isNode(node.callee) ? node.callee : undefined;
    const args = Array.isArray(node.arguments) ? (node.arguments as AstNode[]) : [];
    const [callback] = args;
    const method =
      node.type === 'CallExpression' &&
      callee?.type === 'MemberExpression' &&
      !callee.computed &&
      isNode(callee.property)
        ? callee.property.name
        : undefined;
    if (
      inAsync &&
      typeof method === 'string' &&
      ARRAY_HELPERS[method] &&
      args.length === 1 &&
      callback &&
      FUNCTION_TYPES.has(callback.type) &&
      callback.async !== true &&
      callback.generator !== true &&
      isNode(callee?.object) &&
      hasDirectSyncCall(callback)
    ) {
      // Left of the start, so an inner rewrite or await at the same position nests inside this one.
      output.appendLeft(node.start, `(await (${ARRAY_HELPERS[method]})(`);
      output.overwrite(callee.object.end, callback.start, ', async ');
      output.overwrite(callback.end, node.end, '))');
      madeAsync.add(callback);
    }
    const childAsync = FUNCTION_TYPES.has(node.type) ? node.async === true || madeAsync.has(node) : inAsync;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'parent') continue;
      if (Array.isArray(value)) for (const child of value) if (isNode(child)) visit(child, childAsync);
      if (isNode(value)) visit(value, childAsync);
    }
  };
  visit(program, false);
  return output.toString();
}

function insertGuards(code: string, program: AstNode): string {
  const output = new MagicString(code);
  const awaited = new Set<AstNode>();
  const visit = (node: AstNode, inAsync: boolean): void => {
    if (node.type === 'ImportExpression') {
      output.overwrite(node.start, node.start + IMPORT_KEYWORD.length, IMPORT_NAME, { contentOnly: true });
    }
    const callee = isNode(node.callee) ? node.callee : undefined;
    const syncCall = node.type === 'CallExpression' ? fsSyncName(callee) : undefined;
    if (syncCall && callee) {
      if (!inAsync)
        throw new ScriptCompileError({
          message:
            `${syncCall} cannot run in this non-async function: code mode's fs is async and never blocks. ` +
            `Callbacks of ${Object.keys(ARRAY_HELPERS).join(', ')} are converted for you; anywhere else, ` +
            'make the function async and await node:fs/promises (or use a for loop).',
        });
      awaited.add(callee);
      output.prependRight(node.start, '(await ');
      output.appendLeft(node.end, ')');
    } else if (node.type === 'MemberExpression' && !awaited.has(node) && fsSyncName(node)) {
      throw new ScriptCompileError({
        message:
          `Call ${fsSyncName(node)} directly, e.g. xs.filter((x) => fs.${fsSyncName(node)}(x)), instead of passing it ` +
          "as a value: code mode's fs is async. Prefer await import('node:fs/promises') for async helpers.",
      });
    }
    if (LOOP_TYPES.has(node.type) && isNode(node.body)) {
      const body = node.body;
      if (body.type === 'BlockStatement') output.appendLeft(body.start + 1, GUARD_CALL);
      else {
        output.prependRight(body.start, `{${GUARD_CALL}`);
        output.appendLeft(body.end, '}');
      }
    } else if (node.type === 'StaticBlock') {
      output.appendLeft(code.indexOf('{', node.start) + 1, GUARD_CALL);
    } else if (FUNCTION_TYPES.has(node.type) && isNode(node.body)) {
      const body = node.body;
      if (node.type === 'ArrowFunctionExpression' && node.expression) {
        output.prependRight(body.start, `(${GUARD_NAME}(),`);
        output.appendLeft(body.end, ')');
      } else output.appendLeft(body.start + 1, GUARD_CALL);
    }
    const childAsync = FUNCTION_TYPES.has(node.type) ? node.async === true : inAsync;
    for (const [key, value] of Object.entries(node)) {
      if (key === 'parent') continue;
      if (Array.isArray(value)) for (const child of value) if (isNode(child)) visit(child, childAsync);
      if (isNode(value)) visit(value, childAsync);
    }
  };
  visit(program, false);
  return output.toString();
}

// Built from the ESC code point so the source holds no control character.
const ANSI_PATTERN = new RegExp(`${String.fromCharCode(0x1b)}\\[[0-9;?]*[ -/]*[@-~]`, 'gu');

/** Removes terminal color codes that rolldown and oxc put in diagnostics. */
export function stripAnsi(text: string): string {
  return text.replace(ANSI_PATTERN, '');
}
/**
 * Turns a model-written TypeScript body into guarded JavaScript whose loops and functions call the
 * guard, so a runaway script stops even after an `await`. `main` runs the body as an async IIFE;
 * `import` evaluates to an async function of `args`. Lines of the body stay on the wrapper's line.
 */
export function compileModule(
  source: string,
  kind: keyof typeof WRAPPERS = 'main',
  check?: { request: PoIsolateRequest; builtins: ReadonlySet<string> },
): CompiledScript {
  if (source.length > MAX_SOURCE_CHARS)
    throw new ScriptCompileError({ message: `Script exceeds ${MAX_SOURCE_CHARS} characters.` });
  for (const name of [GUARD_NAME, IMPORT_NAME]) {
    if (source.includes(name)) throw new ScriptCompileError({ message: `"${name}" is reserved.` });
  }
  const [before, after] = WRAPPERS[kind];
  const stripped = transformSync('script.ts', `${before}${source}${after}`, {
    lang: 'ts',
    sourceType: 'script',
    target: 'es2022',
    sourcemap: true,
  });
  if (stripped.errors.length > 0) {
    const wrapped = `${before}${source}`;
    throw new ScriptCompileError({
      message: stripped.errors
        .map((error) => {
          const message = stripAnsi(error.message);
          if (/^.*import statement/u.test(message)) return STATIC_IMPORT_MESSAGE;
          // rolldown's OxcError carries source spans; the declared type is a plain Error.
          const offset = (error as { labels?: readonly { start?: number }[] }).labels?.[0]?.start;
          if (
            typeof offset !== 'number' ||
            offset < before.length ||
            offset > wrapped.length ||
            /\bline \d+/u.test(message)
          )
            return message;
          return `${message} (line ${wrapped.slice(0, offset).split('\n').length})`;
        })
        .join('\n'),
    });
  }
  let program: AstNode;
  try {
    program = parseAst(stripped.code, { lang: 'js', sourceType: 'script' }, 'script.js') as unknown as AstNode;
  } catch (error) {
    const message = stripAnsi(error instanceof Error ? error.message : String(error));
    if (/import statement/u.test(message)) {
      throw new ScriptCompileError({
        message: STATIC_IMPORT_MESSAGE,
      });
    }
    throw new ScriptCompileError({ message });
  }
  if (check?.request.lookupScriptCall) {
    const problem = preflight(program, check.request, stripped.code, check.builtins);
    if (problem) throw new ScriptCompileError({ message: problem });
  }
  const lines = sourceLines(stripped.map?.mappings ?? '');
  const converted = convertArrayCallbacks(stripped.code, program);
  if (converted !== stripped.code)
    program = parseAst(converted, { lang: 'js', sourceType: 'script' }, 'script.js') as unknown as AstNode;
  return { code: insertGuards(converted, program), lineOf: (line) => lines[line - 1] };
}

/** The guarded JavaScript of an exec body. */
export function compileScript(source: string): string {
  return compileModule(source).code;
}
