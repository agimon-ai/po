import { runAtBoundary } from '@agimon-ai/po-core/childRuntime';
import { sha256 } from '@agimon-ai/po-core/runtimeIdentity';
import { Cache, Effect } from 'effect';

import { DesignCheckError } from '../../dataTypes/DesignCheckError';
import { extractStoryExports } from '../storyPreview/exports';
import type { StyleSystemPath } from '../stylePath';
import { tokenDeclarations, type StyleIndexes } from '../workspaceEngine';
import { stripComments } from '../workspaceEngine/comments';
import type { DesignCheckFileSystem } from './type';

const STORY_FILE_PATTERN = /\.stories\.(?:js|jsx|ts|tsx)$/u;
const STORY_EXPORT_PATTERN = /^[A-Za-z_$][A-Za-z0-9_$]*$/u;
const SOURCE_FILE_PATTERN = /\.(?:css|less|sass|scss|js|jsx|md|ts|tsx)$/u;
const CODE_FILE_PATTERN = /\.(?:js|jsx|ts|tsx)$/u;
const CONCURRENCY = 8;
const MAX_FILES = 256;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_TOTAL_BYTES = 8 * 1024 * 1024;
const DEFAULT_MANAGED_TOKEN_PREFIXES = [
  '--po-',
  '--ds-',
  '--color-',
  '--spacing-',
  '--font-',
  '--radius-',
  '--shadow-',
];
const DEFAULT_COLOR_NAMES =
  'red orange amber yellow lime green emerald teal cyan sky blue indigo violet purple fuchsia pink rose slate gray zinc neutral stone'.split(
    ' ',
  );

export interface DesignTargetManifest {
  version: 1;
  appPath: string;
  storyPath: string;
  storyExport: string;
  sourceRoots?: readonly string[];
  styleFiles?: readonly string[];
  principleDocuments?: readonly string[];
  managedTokens?: readonly string[];
  managedTokenPrefixes?: readonly string[];
}

export interface DesignFinding {
  kind: 'policy-violation' | 'unsupported-token' | 'unresolved';
  code: string;
  message: string;
  filePath?: string;
  line?: number;
  value?: string;
}

export interface DesignFingerprint {
  path: string;
  sha256: string;
  bytes: number;
}

export interface DesignCheckReport {
  version: 1;
  status: 'ready' | 'not-ready' | 'incomplete';
  target: DesignTargetManifest;
  fingerprints: readonly DesignFingerprint[];
  violations: readonly DesignFinding[];
  recognized: readonly { value: string; filePath: string; line: number }[];
  unresolved: readonly DesignFinding[];
  coverage: {
    filesChecked: number;
    bytesChecked: number;
    limits: { maxFiles: number; maxFileBytes: number; maxTotalBytes: number };
    classValidation: 'static-extraction-only';
    tokenValidation: 'declared-contract' | 'prefixes-only' | 'not-configured';
  };
}

export interface DesignVerificationResult {
  current: boolean;
  stalePaths: readonly string[];
  report: DesignCheckReport;
}

interface InputFile {
  absolutePath: string;
  relativePath: string;
  bytes: number;
}

interface ReadFile extends InputFile {
  content: string;
}

function checkError(cause: unknown) {
  return new DesignCheckError({ message: cause instanceof Error ? cause.message : String(cause), cause });
}

function io<A>(operation: () => Promise<A>) {
  return Effect.tryPromise({ try: operation, catch: checkError });
}

function isContained(root: string, candidate: string, path: StyleSystemPath): boolean {
  const relative = path.relative(root, candidate);
  return relative === '' || (!relative.startsWith(`..${path.sep}`) && relative !== '..' && !path.isAbsolute(relative));
}

function relativePath(root: string, candidate: string, path: StyleSystemPath): string {
  const relative = path.relative(root, candidate).split(path.sep).join('/');
  return relative === '' ? '.' : relative;
}

function canonicalPath(
  root: string,
  input: string,
  field: string,
  fileSystem: DesignCheckFileSystem,
  path: StyleSystemPath,
): Effect.Effect<string, DesignCheckError> {
  return Effect.gen(function* () {
    if (typeof input !== 'string' || input.trim() === '')
      return yield* Effect.fail(new DesignCheckError({ message: `${field} is required` }));
    const candidate = path.resolve(root, input);
    if (!isContained(root, candidate, path))
      return yield* Effect.fail(new DesignCheckError({ message: field + ' must remain inside the workspace root' }));
    const canonical = yield* io(() => fileSystem.realpath(candidate));
    if (!isContained(root, canonical, path))
      return yield* Effect.fail(new DesignCheckError({ message: `${field} must remain inside the workspace root` }));
    return canonical;
  });
}

function collectFiles(
  root: string,
  inputPath: string,
  files: InputFile[],
  counters: { bytes: number; entries: number },
  fileSystem: DesignCheckFileSystem,
  path: StyleSystemPath,
): Effect.Effect<void, DesignCheckError> {
  return Effect.gen(function* () {
    if (++counters.entries > 4096 || files.length >= MAX_FILES)
      return yield* Effect.fail(
        new DesignCheckError({ message: 'The design check reached its file limit. Narrow sourceRoots.' }),
      );
    const stat = yield* io(() => fileSystem.lstat(inputPath));
    if (stat.isSymbolicLink())
      return yield* Effect.fail(
        new DesignCheckError({
          message: `Symlinked design input is not allowed: ${relativePath(root, inputPath, path)}`,
        }),
      );
    if (stat.isDirectory()) {
      const entries = (yield* io(() => fileSystem.readdir(inputPath, { withFileTypes: true }))).sort((left, right) =>
        left.name.localeCompare(right.name),
      );
      for (const entry of entries) {
        if (entry.name === 'node_modules' || entry.name === '.git' || entry.name === 'dist' || entry.name === '.tmp')
          continue;
        yield* collectFiles(root, path.join(inputPath, entry.name), files, counters, fileSystem, path);
      }
      return;
    }
    if (!stat.isFile() || !SOURCE_FILE_PATTERN.test(inputPath)) return;
    if (stat.size > MAX_FILE_BYTES)
      return yield* Effect.fail(
        new DesignCheckError({ message: `Design input is too large: ${relativePath(root, inputPath, path)}` }),
      );
    counters.bytes += stat.size;
    if (counters.bytes > MAX_TOTAL_BYTES)
      return yield* Effect.fail(
        new DesignCheckError({ message: 'The design check reached its byte limit. Narrow sourceRoots.' }),
      );
    files.push({ absolutePath: inputPath, relativePath: relativePath(root, inputPath, path), bytes: stat.size });
  });
}

function lineAt(source: string, index: number): number {
  return source.slice(0, index).split('\n').length;
}

function addFinding(findings: DesignFinding[], finding: DesignFinding): void {
  if (
    findings.some(
      (existing) =>
        existing.kind === finding.kind &&
        existing.code === finding.code &&
        existing.filePath === finding.filePath &&
        existing.line === finding.line &&
        existing.value === finding.value,
    )
  )
    return;
  findings.push(finding);
}

type ClassValue = { value: string; index: number; dynamic: boolean };

const QUOTED_LITERAL = /(['"])([^'"\n]*)\1/gu;
const CLASS_LITERAL = '\u0001';
const COMPARED_LITERAL = '\u0002';
const CONDITION = `[\\w$.\\s!&|()=<>${COMPARED_LITERAL}]+`;
const CONDITIONAL_ARGUMENT = new RegExp(
  `^\\s*(?:${CLASS_LITERAL}|${CONDITION}&&\\s*${CLASS_LITERAL}|${CONDITION}\\?\\s*${CLASS_LITERAL}\\s*:\\s*${CLASS_LITERAL})\\s*$`,
  'u',
);
const BRACKET_CLOSERS: Readonly<Record<string, string>> = { '(': ')', '{': '}', '[': ']' };

/** Text between the bracket at `open` and its match, skipping quoted and template text. */
function enclosed(source: string, open: number): string | undefined {
  const closers = [BRACKET_CLOSERS[source[open] ?? ''] ?? ''];
  for (let index = open + 1; index < source.length; index += 1) {
    const char = source[index]!;
    if (closers.at(-1) === '`') {
      if (char === '`') closers.pop();
      else if (char === '$' && source[index + 1] === '{') {
        closers.push('}');
        index += 1;
      }
      continue;
    }
    if (char === '"' || char === "'") {
      const end = source.indexOf(char, index + 1);
      if (end < 0) return undefined;
      index = end;
    } else if (char === '`') closers.push('`');
    else if (BRACKET_CLOSERS[char] !== undefined) closers.push(BRACKET_CLOSERS[char]);
    else if (char === ')' || char === '}' || char === ']') {
      if (closers.pop() !== char) return undefined;
      if (closers.length === 0) return source.slice(open + 1, index);
    }
  }
  return undefined;
}

/**
 * Every class an expression can yield when its only logic is conditions choosing
 * whole string literals: `a ${on ? 'b' : 'c'}`, cn('a', on && 'b'). Undefined when
 * any class could come from a variable, so the caller reports it as dynamic.
 */
function conditionalClasses(expression: string): string[] | undefined {
  const trimmed = expression.trim();
  if (trimmed.length > 1 && trimmed.startsWith('`') && trimmed.endsWith('`')) {
    const body = trimmed.slice(1, -1);
    const classes: string[] = [];
    let cursor = 0;
    while (cursor <= body.length) {
      const start = body.indexOf('${', cursor);
      if (start < 0) {
        classes.push(body.slice(cursor));
        break;
      }
      classes.push(body.slice(cursor, start));
      const inner = enclosed(body, start + 1);
      const nested = inner === undefined ? undefined : conditionalClasses(inner);
      if (inner === undefined || nested === undefined) return undefined;
      classes.push(...nested);
      cursor = start + inner.length + 3;
    }
    // A backtick left in a static part means this was not one template literal.
    return classes.some((value) => value.includes('`')) ? undefined : classes;
  }
  const classes: string[] = [];
  let shape = '';
  let last = 0;
  for (const match of trimmed.matchAll(QUOTED_LITERAL)) {
    const index = match.index ?? 0;
    // A literal compared against (`tone === 'error'`) is a condition, not a class.
    const compared =
      /[=!]==?$/u.test(trimmed.slice(0, index).trimEnd()) ||
      /^[=!]==?/u.test(trimmed.slice(index + match[0].length).trimStart());
    shape += trimmed.slice(last, index) + (compared ? COMPARED_LITERAL : CLASS_LITERAL);
    if (!compared) classes.push(match[2] ?? '');
    last = index + match[0].length;
  }
  shape += trimmed.slice(last);
  return shape.split(',').every((part) => part.trim() === '' || CONDITIONAL_ARGUMENT.test(part)) ? classes : undefined;
}

function extractClassValues(source: string): ClassValue[] {
  const values: ClassValue[] = [];
  const addExpression = (expression: string, index: number): void => {
    const classes = conditionalClasses(expression);
    if (classes !== undefined) {
      for (const value of classes) values.push({ value, index, dynamic: false });
      return;
    }
    values.push({ value: expression.trim(), index, dynamic: true });
    // Literal parts of an unevaluated expression still get the policy check.
    for (const part of expression.matchAll(QUOTED_LITERAL))
      values.push({ value: part[2] ?? '', index: index + (part.index ?? 0), dynamic: false });
  };
  const literalAttribute = /\bclassName\s*=\s*(?:"([^"]*)"|'([^']*)')/gu;
  for (const match of source.matchAll(literalAttribute)) {
    values.push({ value: match[1] ?? match[2] ?? '', index: match.index ?? 0, dynamic: false });
  }
  const expressionAttribute = /\bclassName\s*=\s*\{/gu;
  for (const match of source.matchAll(expressionAttribute)) {
    const index = match.index ?? 0;
    const body = enclosed(source, index + match[0].length - 1);
    // Helper calls are evaluated by the helper pass below.
    if (body !== undefined && /^\s*(?:cn|clsx|cva|tv)\s*\([\s\S]*\)\s*$/u.test(body)) continue;
    addExpression(body ?? source.slice(index, source.indexOf('\n', index)), index);
  }
  const helper = /\b(?:cn|clsx|cva|tv)\s*\(/gu;
  for (const match of source.matchAll(helper)) {
    const open = (match.index ?? 0) + match[0].length - 1;
    const body = enclosed(source, open);
    if (body !== undefined) addExpression(body, open + 1);
  }
  return values;
}

function isMarker(value: string): boolean {
  return /^(?:group|peer|dark|light|container|prose)(?:[-:/].*)?$/u.test(value);
}

function policyViolation(value: string): string | undefined {
  const base = value.split('/')[0] ?? value;
  const colorPattern = new RegExp(
    `^(?:bg|text|border|from|to|via|ring|decoration|divide|outline|shadow)-(?:${DEFAULT_COLOR_NAMES.join('|')})-(?:50|[1-9]00)$`,
    'u',
  );
  if (colorPattern.test(base)) return 'raw-theme-color';
  if (/^(?:text|rounded|tracking|leading)-\[[^\]]+\]$/u.test(value)) return 'arbitrary-style-value';
  if (/^(?:bg|text|border|from|to|via|ring)-\[(?:#|rgb|hsl)/u.test(value)) return 'raw-theme-color';
  return undefined;
}

function tokenReferences(source: string): Array<{ name: string; index: number }> {
  return [...source.matchAll(/var\(\s*(--[A-Za-z0-9_-]+)/gu)].map((match) => ({
    name: match[1]!,
    index: match.index ?? 0,
  }));
}

function remoteSpecifier(specifier: string): boolean {
  return /^(?:https?:|data:|file:|\/\/)/iu.test(specifier);
}

type ImportProbes = Cache.Cache<string, 'escape' | 'file' | 'missing'>;
function importProbes(root: string, files: DesignCheckFileSystem, path: StyleSystemPath) {
  // Cache the whole resolution, including misses, rather than replaying the
  // extension search and allocating fourteen keys on each repeated import.
  return Cache.make({
    capacity: 4096,
    lookup: (candidate: string) =>
      Effect.gen(function* () {
        const candidates = [
          candidate,
          ...['.js', '.jsx', '.ts', '.tsx', '.css', '.scss', '.sass', '.less'].map(
            (extension) => `${candidate}${extension}`,
          ),
          ...['index.js', 'index.jsx', 'index.ts', 'index.tsx', 'index.css'].map((name) => path.join(candidate, name)),
        ];
        for (const possible of candidates) {
          const result = yield* Effect.gen(function* () {
            const canonical = yield* io(() => files.realpath(possible));
            if (!isContained(root, canonical, path)) return 'escape' as const;
            const stat = yield* io(() => files.lstat(canonical));
            return stat.isFile() ? ('file' as const) : ('missing' as const);
          }).pipe(Effect.orElseSucceed(() => 'missing' as const));
          if (result !== 'missing') return result;
        }
        return 'missing' as const;
      }),
  });
}

function importExists(
  root: string,
  file: ReadFile,
  specifier: string,
  unresolved: DesignFinding[],
  violations: DesignFinding[],
  index: number,
  probes: ImportProbes,
  path: StyleSystemPath,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    if (remoteSpecifier(specifier)) {
      addFinding(violations, {
        kind: 'policy-violation',
        code: 'remote-import',
        message: 'Remote and non-workspace imports are not allowed during a read-only design check.',
        filePath: file.relativePath,
        line: lineAt(file.content, index),
        value: specifier,
      });
      return;
    }
    if (!specifier.startsWith('.') && !path.isAbsolute(specifier)) return;
    if (path.isAbsolute(specifier)) {
      addFinding(violations, {
        kind: 'policy-violation',
        code: 'absolute-import',
        message: 'Absolute imports are not admitted by the workspace design check.',
        filePath: file.relativePath,
        line: lineAt(file.content, index),
        value: specifier,
      });
      return;
    }
    const cleanSpecifier = specifier.split(/[?#]/u)[0]!;
    const candidate = path.resolve(path.dirname(file.absolutePath), cleanSpecifier);
    if (!isContained(root, candidate, path)) {
      addFinding(violations, {
        kind: 'policy-violation',
        code: 'import-traversal',
        message: 'A relative import escapes the admitted workspace.',
        filePath: file.relativePath,
        line: lineAt(file.content, index),
        value: specifier,
      });
      return;
    }
    const result = yield* Cache.get(probes, candidate);
    if (result === 'file') return;
    if (result === 'escape') {
      addFinding(violations, {
        kind: 'policy-violation',
        code: 'import-symlink-escape',
        message: 'A relative import resolves through a symlink outside the admitted workspace.',
        filePath: file.relativePath,
        line: lineAt(file.content, index),
        value: specifier,
      });
      return;
    }
    addFinding(unresolved, {
      kind: 'unresolved',
      code: 'missing-import',
      message: 'A relative import could not be resolved within the admitted workspace.',
      filePath: file.relativePath,
      line: lineAt(file.content, index),
      value: specifier,
    });
  });
}

function inspectSource(
  root: string,
  file: ReadFile,
  unresolved: DesignFinding[],
  violations: DesignFinding[],
  probes: ImportProbes,
  path: StyleSystemPath,
): Effect.Effect<void> {
  return Effect.gen(function* () {
    const source = stripComments(file.content);
    if (/\.(?:css|less|sass|scss)$/u.test(file.relativePath)) {
      const directives = /@(plugin|config)\b/gu;
      for (const match of source.matchAll(directives)) {
        addFinding(violations, {
          kind: 'policy-violation',
          code: 'executable-style-directive',
          message: `The @${match[1]} directive is executable configuration and is not run by a read-only check.`,
          filePath: file.relativePath,
          line: lineAt(file.content, match.index ?? 0),
          value: `@${match[1]}`,
        });
      }
      const cssImports = /@(?:import|use|forward)\s+(?:url\(\s*)?['"]?([^'")\s]+)['"]?\s*\)?/gu;
      for (const match of source.matchAll(cssImports)) {
        yield* importExists(root, file, match[1]!, unresolved, violations, match.index ?? 0, probes, path);
      }
    }
    if (!CODE_FILE_PATTERN.test(file.relativePath)) return;
    const patterns = [
      /\bimport\s+(?:[^'"]*?\sfrom\s*)?['"]([^'"]+)['"]/gu,
      /\bexport\s+(?:[^'"]*?\sfrom\s*)?['"]([^'"]+)['"]/gu,
      /\b(?:require|import)\s*\(\s*['"]([^'"]+)['"]/gu,
    ];
    for (const pattern of patterns) {
      for (const match of source.matchAll(pattern)) {
        yield* importExists(root, file, match[1]!, unresolved, violations, match.index ?? 0, probes, path);
      }
    }
  });
}
function parseTarget(value: unknown): DesignTargetManifest {
  if (typeof value !== 'object' || value === null) throw new Error('The design target must be a JSON object.');
  const candidate = value as Record<string, unknown>;
  const stringField = (name: string): string => {
    const field = candidate[name];
    if (typeof field !== 'string' || field.length > 4096 || field.trim() === '')
      throw new Error(`The design target field '${name}' is required.`);
    return field;
  };
  const stringList = (name: string): readonly string[] | undefined => {
    const field = candidate[name];
    if (field === undefined) return undefined;
    if (
      !Array.isArray(field) ||
      field.length > MAX_FILES ||
      field.some((item) => typeof item !== 'string' || item.length > 4096 || item.trim() === '')
    ) {
      throw new Error(`The design target field '${name}' must be a list of non-empty strings.`);
    }
    return field;
  };
  if (candidate.version !== 1) throw new Error('The design target version must be 1.');
  const storyExport = stringField('storyExport');
  if (!STORY_EXPORT_PATTERN.test(storyExport))
    throw new Error('The design target storyExport must be an exact JavaScript named export.');
  return {
    version: 1,
    appPath: stringField('appPath'),
    storyPath: stringField('storyPath'),
    storyExport,
    sourceRoots: stringList('sourceRoots'),
    styleFiles: stringList('styleFiles'),
    principleDocuments: stringList('principleDocuments'),
    managedTokens: stringList('managedTokens'),
    managedTokenPrefixes: stringList('managedTokenPrefixes'),
  };
}

function requireDesignCheckFiles(files: DesignCheckFileSystem | undefined, operation: string): DesignCheckFileSystem {
  if (files === undefined) throw new Error(`${operation} requires an injected DesignCheckFileSystem.`);
  return files;
}

function requireDesignCheckPath(hostPath: StyleSystemPath | undefined, operation: string): StyleSystemPath {
  if (hostPath === undefined) throw new Error(`${operation} requires an injected StyleSystemPath.`);
  return hostPath;
}

export function readDesignTarget(filePath: string, fileSystem: DesignCheckFileSystem): Promise<DesignTargetManifest> {
  const checkedFiles = requireDesignCheckFiles(fileSystem, 'readDesignTarget');
  return checkedFiles.readFile(filePath, 'utf8').then((content) => parseTarget(JSON.parse(content)));
}

export function checkDesignTargetEffect(
  target: DesignTargetManifest,
  workspaceRoot: string,
  fileSystem: DesignCheckFileSystem,
  path: StyleSystemPath,
  indexes?: StyleIndexes,
): Effect.Effect<DesignCheckReport, DesignCheckError> {
  return Effect.gen(function* () {
    const root = yield* io(() => fileSystem.realpath(workspaceRoot));
    if (!STORY_EXPORT_PATTERN.test(target.storyExport))
      return yield* Effect.fail(
        new DesignCheckError({ message: 'The design target storyExport must be an exact JavaScript named export.' }),
      );
    const storyPath = yield* canonicalPath(root, target.storyPath, 'storyPath', fileSystem, path);
    if (!STORY_FILE_PATTERN.test(storyPath))
      return yield* Effect.fail(
        new DesignCheckError({
          message: 'storyPath must name a .stories.js, .stories.jsx, .stories.ts, or .stories.tsx file',
        }),
      );
    const appPath = yield* canonicalPath(root, target.appPath, 'appPath', fileSystem, path);
    const inputs = new Map<string, InputFile>();
    const counters = { bytes: 0, entries: 0 };
    const coverageFindings: DesignFinding[] = [];
    const addInput = (input: string, field: string) =>
      Effect.gen(function* () {
        const candidate = yield* canonicalPath(root, input, field, fileSystem, path);
        const files: InputFile[] = [];
        yield* collectFiles(root, candidate, files, counters, fileSystem, path);
        if (files.length === 0) {
          addFinding(coverageFindings, {
            kind: 'unresolved',
            code: 'input-not-covered',
            message: `No supported source files were found for ${field} input '${relativePath(root, candidate, path)}'.`,
            filePath: relativePath(root, candidate, path),
          });
        } else if (field === 'sourceRoots' && !files.some((file) => CODE_FILE_PATTERN.test(file.relativePath))) {
          addFinding(coverageFindings, {
            kind: 'unresolved',
            code: 'source-root-no-code',
            message: `The source root '${relativePath(root, candidate, path)}' contains no statically inspectable component source files.`,
            filePath: relativePath(root, candidate, path),
          });
        }
        for (const file of files) inputs.set(file.absolutePath, file);
      });
    yield* addInput(target.storyPath, 'storyPath');
    for (const input of target.sourceRoots ?? []) yield* addInput(input, 'sourceRoots');
    for (const input of target.styleFiles ?? []) yield* addInput(input, 'styleFiles');
    for (const input of target.principleDocuments ?? []) yield* addInput(input, 'principleDocuments');

    const ordered = [...inputs.values()].sort((left, right) => left.relativePath.localeCompare(right.relativePath));
    const files = yield* Effect.forEach(
      ordered,
      (file) =>
        io(() => fileSystem.readFile(file.absolutePath, 'utf8')).pipe(Effect.map((content) => ({ ...file, content }))),
      { concurrency: CONCURRENCY },
    );
    const violations: DesignFinding[] = [];
    const unresolved: DesignFinding[] = [...coverageFindings];
    const recognized: Array<{ value: string; filePath: string; line: number }> = [];
    const story = files.find((file) => file.absolutePath === storyPath);
    if (story === undefined)
      return yield* Effect.fail(
        new DesignCheckError({ message: 'The story file was not included in the design inputs.' }),
      );
    if (
      !(indexes?.storyExports ?? extractStoryExports)(story.content).some(
        (entry) => entry.exportName === target.storyExport,
      )
    ) {
      addFinding(violations, {
        kind: 'policy-violation',
        code: 'story-export-missing',
        message: `Story export '${target.storyExport}' was not found in ${story.relativePath}.`,
        filePath: story.relativePath,
        value: target.storyExport,
      });
    }

    const probes = yield* importProbes(root, fileSystem, path);
    const inspections = yield* Effect.forEach(
      files,
      (file) =>
        Effect.gen(function* () {
          const localUnresolved: DesignFinding[] = [];
          const localViolations: DesignFinding[] = [];
          yield* inspectSource(root, file, localUnresolved, localViolations, probes, path);
          return { localUnresolved, localViolations };
        }),
      { concurrency: CONCURRENCY },
    );
    for (const inspection of inspections) {
      unresolved.push(...inspection.localUnresolved);
      violations.push(...inspection.localViolations);
    }
    if (!files.some((file) => /\.(?:css|less|sass|scss)$/u.test(file.relativePath))) {
      addFinding(unresolved, {
        kind: 'unresolved',
        code: 'style-context-not-declared',
        message: 'No CSS or token stylesheet was included, so style and token coverage is incomplete.',
      });
    }

    for (const file of files) {
      if (!CODE_FILE_PATTERN.test(file.relativePath)) continue;
      for (const classValue of extractClassValues(stripComments(file.content))) {
        if (classValue.dynamic) {
          addFinding(unresolved, {
            kind: 'unresolved',
            code: 'dynamic-class-expression',
            message: 'The class expression is dynamic and was not evaluated.',
            filePath: file.relativePath,
            line: lineAt(file.content, classValue.index),
            value: classValue.value,
          });
          continue;
        }
        for (const value of classValue.value.split(/\s+/u).filter(Boolean)) {
          recognized.push({ value, filePath: file.relativePath, line: lineAt(file.content, classValue.index) });
          const code = policyViolation(value);
          if (code !== undefined) {
            addFinding(violations, {
              kind: 'policy-violation',
              code,
              message: `${value} is not an approved semantic design token or scale value.`,
              filePath: file.relativePath,
              line: lineAt(file.content, classValue.index),
              value,
            });
          } else if (isMarker(value)) {
            // Marker classes are valid CSS selectors even when they emit no utility rule.
          }
        }
      }
    }

    const cssInputs = files.filter((file) => /\.(?:css|less|sass|scss)$/u.test(file.relativePath));
    const availableTokens = new Set(cssInputs.flatMap((file) => (indexes?.tokens ?? tokenDeclarations)(file.content)));
    const configuredTokens = target.managedTokens === undefined ? undefined : new Set(target.managedTokens);
    const prefixes = target.managedTokenPrefixes ?? DEFAULT_MANAGED_TOKEN_PREFIXES;
    let tokenValidation: DesignCheckReport['coverage']['tokenValidation'] = 'not-configured';
    for (const file of files) {
      for (const reference of tokenReferences(stripComments(file.content))) {
        const managed =
          configuredTokens?.has(reference.name) || prefixes.some((prefix) => reference.name.startsWith(prefix));
        if (!managed) continue;
        tokenValidation = configuredTokens === undefined ? 'prefixes-only' : 'declared-contract';
        if (availableTokens.has(reference.name) || configuredTokens?.has(reference.name)) continue;
        if (configuredTokens !== undefined) {
          addFinding(violations, {
            kind: 'unsupported-token',
            code: 'managed-token-missing',
            message: `Managed design token '${reference.name}' is not declared by the admitted CSS inputs.`,
            filePath: file.relativePath,
            line: lineAt(file.content, reference.index),
            value: reference.name,
          });
        } else {
          addFinding(unresolved, {
            kind: 'unresolved',
            code: 'token-contract-missing',
            message: `The managed token '${reference.name}' could not be verified without an explicit token contract.`,
            filePath: file.relativePath,
            line: lineAt(file.content, reference.index),
            value: reference.name,
          });
        }
      }
    }
    if (target.sourceRoots === undefined || target.sourceRoots.length === 0) {
      addFinding(unresolved, {
        kind: 'unresolved',
        code: 'source-roots-not-declared',
        message: 'No component source roots were declared, so the check is story-local.',
      });
    }

    const fingerprints = files.map((file) => ({
      path: file.relativePath,
      sha256: sha256(file.content),
      bytes: file.bytes,
    }));
    const status = violations.length > 0 ? 'not-ready' : unresolved.length > 0 ? 'incomplete' : 'ready';
    return {
      version: 1,
      status,
      target: { ...target, appPath: relativePath(root, appPath, path), storyPath: relativePath(root, storyPath, path) },
      fingerprints,
      violations,
      recognized,
      unresolved,
      coverage: {
        filesChecked: files.length,
        bytesChecked: counters.bytes,
        limits: { maxFiles: MAX_FILES, maxFileBytes: MAX_FILE_BYTES, maxTotalBytes: MAX_TOTAL_BYTES },
        classValidation: 'static-extraction-only',
        tokenValidation,
      },
    } satisfies DesignCheckReport;
  });
}

export function verifyDesignReportEffect(
  reportPath: string,
  workspaceRoot: string,
  fileSystem: DesignCheckFileSystem,
  path: StyleSystemPath,
  indexes?: StyleIndexes,
): Effect.Effect<DesignVerificationResult, DesignCheckError> {
  return Effect.gen(function* () {
    const text = yield* io(() => fileSystem.readFile(reportPath, 'utf8'));
    const report = yield* Effect.try({
      try: () => JSON.parse(text) as DesignCheckReport,
      catch: checkError,
    });
    if (report?.version !== 1 || !Array.isArray(report.fingerprints) || report.target === undefined)
      return yield* Effect.fail(new DesignCheckError({ message: 'The readiness report is not version 1.' }));
    if (
      report.fingerprints.length > MAX_FILES ||
      report.fingerprints.some((entry) => typeof entry?.path !== 'string' || entry.path.length > 4096)
    )
      return yield* Effect.fail(new DesignCheckError({ message: 'Invalid design fingerprints.' }));
    const root = yield* io(() => fileSystem.realpath(workspaceRoot));
    const stale = yield* Effect.forEach(
      report.fingerprints,
      (fingerprint) =>
        Effect.gen(function* () {
          const absolute = yield* canonicalPath(root, fingerprint.path, 'fingerprint path', fileSystem, path);
          const content = yield* io(() => fileSystem.readFile(absolute));
          return sha256(content) !== fingerprint.sha256;
        }).pipe(Effect.orElseSucceed(() => true)),
      { concurrency: CONCURRENCY },
    );
    const stalePaths = report.fingerprints.filter((_, index) => stale[index]).map(({ path }) => path);
    const fresh = yield* Effect.try({ try: () => parseTarget(report.target), catch: checkError }).pipe(
      Effect.flatMap((target) => checkDesignTargetEffect(target, root, fileSystem, path, indexes)),
      Effect.orElseSucceed(() => undefined),
    );
    const evidence = (value: DesignCheckReport) =>
      JSON.stringify({
        status: value.status,
        target: value.target,
        fingerprints: value.fingerprints,
        violations: value.violations,
        recognized: value.recognized,
        unresolved: value.unresolved,
        coverage: value.coverage,
      });
    if (!fresh || evidence(fresh) !== evidence(report)) stalePaths.push('[check]');
    return { current: stalePaths.length === 0, stalePaths: [...new Set(stalePaths)], report };
  });
}

export function checkDesignTarget(
  target: DesignTargetManifest,
  root: string,
  files: DesignCheckFileSystem,
  hostPath: StyleSystemPath,
): Promise<DesignCheckReport> {
  return runAtBoundary(
    checkDesignTargetEffect(
      target,
      root,
      requireDesignCheckFiles(files, 'checkDesignTarget'),
      requireDesignCheckPath(hostPath, 'checkDesignTarget'),
    ),
  );
}

export function verifyDesignReport(
  reportPath: string,
  root: string,
  files: DesignCheckFileSystem,
  hostPath: StyleSystemPath,
): Promise<DesignVerificationResult> {
  return runAtBoundary(
    verifyDesignReportEffect(
      reportPath,
      root,
      requireDesignCheckFiles(files, 'verifyDesignReport'),
      requireDesignCheckPath(hostPath, 'verifyDesignReport'),
    ),
  );
}
