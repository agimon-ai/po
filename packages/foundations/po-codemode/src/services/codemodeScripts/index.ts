import type { PoCodemodeService } from '@agimon-ai/po-core/codemode';
import { BACKGROUND_CONTEXT, getOrThrow, type FileSystem } from '@agimon-ai/po-core/platform';
import { Effect, Semaphore, type Path } from 'effect';

import { scriptPath, toPathModuleLike } from '../fsModule/platform';
import type { PathModuleLike } from '../fsModule/sessionPath';
import type { CodemodeScriptEntry, CodemodeScriptsAccess, CodemodeScriptsPort } from './type';

const SESSION_FOLDER = 'codemode';
const SESSION_PREFIX = 'session:';
const EXTENSION = '.ts';
const EXEC_FILE = /^exec-(\d+)\.ts$/u;
const DOC_COMMENT = /^\s*\/\*\*([\s\S]*?)\*\//u;
const MAX_DESCRIPTION_CHARS = 160;
const numericOrder = new Intl.Collator(undefined, { numeric: true });
const DEFAULT_LIST_LIMIT = 200;

export interface CodemodeScriptsOptions {
  readonly run: <A, E>(program: Effect.Effect<A, E>) => Promise<A>;
  readonly registry: PoCodemodeService;
  /** Resolved per call, so services bound after the root still work. */
  readonly fs: () => FileSystem | undefined;
  /** The session's `po/session-files` temporary directory. */
  readonly temporaryDirectory: () => string | undefined;
  /** Optional injected host path service; defaults to the portable POSIX fallback. */
  readonly path?: Path.Path | PathModuleLike;
}

const withExtension = (name: string): string => (name.endsWith(EXTENSION) ? name : `${name}${EXTENSION}`);

/** `name` inside `root`, plus whether `..` segments would leave it. Lexical, like pathRefusal. */
function within(
  root: string,
  name: string,
  posix: PathModuleLike,
): { readonly target: string; readonly escaped: boolean } {
  const base = posix.normalize(root).replace(/\/+$/u, '');
  const target = posix.normalize(`${base}/${name}`);
  return { target, escaped: !target.startsWith(`${base}/`) };
}

/** First paragraph of a leading `/** ... *\/` comment, else the first line of code, on one line. */
export function describeScript(source: string): string {
  const doc = DOC_COMMENT.exec(source)?.[1];
  const lines = doc === undefined ? source.split('\n') : doc.split('\n').map((line) => line.replace(/^\s*\*\s?/u, ''));
  const paragraph: string[] = [];
  for (const line of lines.map((item) => item.trim())) {
    if (line) paragraph.push(line);
    else if (paragraph.length > 0) break;
    if (doc === undefined && paragraph.length > 0) break;
  }
  const text = paragraph.join(' ');
  return text.length <= MAX_DESCRIPTION_CHARS ? text : `${text.slice(0, MAX_DESCRIPTION_CHARS - 3)}...`;
}

/** Session scripts live in `<temporaryDirectory>/codemode`; domain scripts in registered folders. */
export class FileSystemCodemodeScriptsService implements CodemodeScriptsPort {
  private readonly saves = Semaphore.makeUnsafe(1);

  private readonly posix: PathModuleLike;

  private sequence?: { fsId: string; directory: string; last: number };

  constructor(private readonly options: CodemodeScriptsOptions) {
    const hostPath = options.path ? toPathModuleLike(options.path) : scriptPath;
    this.posix = hostPath.posix ?? scriptPath.posix ?? scriptPath;
  }

  private sessionDirectory(): string | undefined {
    const base = this.options.temporaryDirectory();
    return base === undefined ? undefined : `${base}/${SESSION_FOLDER}`;
  }

  private requireFs(): FileSystem {
    const fs = this.options.fs();
    if (!fs) throw new Error('Saved scripts need a file system, which this host does not provide.');
    return fs;
  }

  /** Local-only folders join the selected domains for local callers and never reach remote ones. */
  private sources(domains?: readonly string[], access?: CodemodeScriptsAccess) {
    return this.options.registry.listScripts().filter((source) => {
      if (source.boundaryOnly) return false;
      return source.localOnly === true ? access?.remote !== true : !domains || domains.includes(source.domain);
    });
  }

  /**
   * Only the immediate files of a registered local-only folder are visible. A permanent folder does not implicitly
   * grant access to pending subfolders belonging to other sessions. Remote callers cannot read even the immediate files.
   * ponytail: lexical containment, not a filesystem sandbox. Resolve real paths if symlink isolation is needed.
   */
  private pathRefusal(path: string, access?: CodemodeScriptsAccess): string | undefined {
    const target = this.posix.normalize(path);
    const parent = this.posix.dirname(target);
    const foldedTarget = target.normalize().toLowerCase();
    let insideLocalOnly = false;
    for (const source of this.options.registry.listScripts()) {
      if (source.localOnly !== true) continue;
      const root = this.posix.normalize(source.directory).replace(/\/+$/u, '');
      // Refuse aliases on case-insensitive volumes without granting any additional local paths.
      const foldedRoot = root.normalize().toLowerCase();
      if (foldedTarget !== foldedRoot && !foldedTarget.startsWith(`${foldedRoot}/`)) continue;
      if (access?.remote === true) return 'Remote callers cannot import local-only scripts.';
      if (!source.boundaryOnly && parent === root) return undefined;
      insideLocalOnly = true;
    }
    return insideLocalOnly ? 'This script folder is not available to this session.' : undefined;
  }

  /** `.ts` file names in a folder; a missing folder has none. */
  private async names(fs: FileSystem, directory: string): Promise<string[]> {
    const listed = await fs.listDir(directory, BACKGROUND_CONTEXT);
    if (!listed.ok && listed.error.code === 'not_found') return [];
    return getOrThrow(listed)
      .filter((info) => info.kind === 'file' && info.name.endsWith(EXTENSION))
      .map((info) => info.name)
      .sort(numericOrder.compare);
  }

  save(code: string) {
    return this.options.run(this.saves.withPermits(1)(Effect.promise(() => this.saveNext(code))));
  }

  private async saveNext(code: string) {
    const fs = this.options.fs();
    const directory = this.sessionDirectory();
    if (!fs || directory === undefined) return undefined;
    getOrThrow(await fs.createDir(directory, { recursive: true }, BACKGROUND_CONTEXT));
    // Only reuse a cursor if the host can atomically reject a stale filename.
    const cursor = this.sequence;
    if (fs.writeFileWithOptions && cursor?.fsId === fs.id && cursor.directory === directory) {
      const saved = await this.writeNumbered(fs, directory, cursor.last + 1, code, false);
      if (saved) return saved;
    }
    // Cold start or another writer advanced the sequence. Never sort or spread the full history.
    let last = 0;
    for (const entry of getOrThrow(await fs.listDir(directory, BACKGROUND_CONTEXT))) {
      const match = EXEC_FILE.exec(entry.name);
      if (match) last = Math.max(last, Number(match[1]));
    }
    for (let attempt = 0; attempt < 8; attempt++) {
      const saved = await this.writeNumbered(fs, directory, ++last, code, true);
      if (saved) return saved;
    }
    throw new Error('Could not reserve a session script number.');
  }

  private async writeNumbered(fs: FileSystem, directory: string, number: number, code: string, freshlyListed: boolean) {
    if (!Number.isSafeInteger(number)) throw new Error('Session script number out of range.');
    const name = `exec-${number}`;
    const path = `${directory}/${name}${EXTENSION}`;
    const result = await fs.writeFileWithOptions?.(path, code, { flag: 'wx' }, BACKGROUND_CONTEXT);
    if (result?.ok) {
      this.sequence = { fsId: fs.id, directory, last: number };
    } else {
      if (result?.error.code === 'already_exists') return undefined;
      if (result && result.error.code !== 'not_supported') getOrThrow(result);
      // Legacy hosts need a fresh listing before every ordinary write.
      this.sequence = undefined;
      if (!freshlyListed) return undefined;
      getOrThrow(await fs.writeFile(path, code, BACKGROUND_CONTEXT));
    }
    return { specifier: `${SESSION_PREFIX}${name}`, path };
  }

  async saveLog(text: string): Promise<string | undefined> {
    const fs = this.options.fs();
    const directory = this.sessionDirectory();
    if (!fs || directory === undefined) return undefined;
    getOrThrow(await fs.createDir(directory, { recursive: true }, BACKGROUND_CONTEXT));
    const path = `${directory}/exec-${crypto.randomUUID()}.log`;
    getOrThrow(await fs.writeFile(path, `${text}\n`, BACKGROUND_CONTEXT));
    return path;
  }
  /** The specifier `import()` takes for a resolved path: `session:<name>` for this session's saved scripts. */
  specifierFor(path: string): string {
    const target = this.posix.normalize(path);
    const session = this.sessionDirectory();
    if (session === undefined || !target.endsWith(EXTENSION)) return target;
    const root = this.posix.normalize(session).replace(/\/+$/u, '');
    if (this.posix.dirname(target) !== root) return target;
    return `${SESSION_PREFIX}${target.slice(root.length + 1, -EXTENSION.length)}`;
  }

  /** Paths a specifier may name. An `escaped` path climbs out of its folder: it is checked, never read. */
  private candidates(
    specifier: string,
    domains?: readonly string[],
    access?: CodemodeScriptsAccess,
  ): { readonly target: string; readonly escaped: boolean }[] {
    if (specifier.startsWith('/')) return [{ target: specifier, escaped: false }];
    const session = this.sessionDirectory();
    if (specifier.startsWith(SESSION_PREFIX)) {
      return session === undefined
        ? []
        : [within(session, withExtension(specifier.slice(SESSION_PREFIX.length)), this.posix)];
    }
    const slash = specifier.indexOf('/');
    const domain = slash > 0 ? specifier.slice(0, slash) : undefined;
    const folders = this.sources(domains, access).filter((source) => source.domain === domain);
    if (folders.length > 0) {
      const name = withExtension(specifier.slice(slash + 1));
      return folders
        .filter((source) => !source.localOnly || !name.includes('/'))
        .map((source) => within(source.directory, name, this.posix));
    }
    if (session !== undefined && (specifier.startsWith('.') || specifier.endsWith(EXTENSION))) {
      return [within(session, withExtension(specifier.replace(/^\.\//u, '')), this.posix)];
    }
    return [];
  }

  async resolve(specifier: string, domains?: readonly string[], access?: CodemodeScriptsAccess) {
    const fs = this.requireFs();
    let refusal: string | undefined;
    for (const { target: path, escaped } of this.candidates(specifier, domains, access)) {
      const blocked =
        this.pathRefusal(path, access) ?? (escaped ? 'Script specifiers cannot leave their folder.' : undefined);
      if (blocked) {
        refusal ??= blocked;
        continue;
      }
      const read = await fs.readTextFile(path, BACKGROUND_CONTEXT);
      if (read.ok) return { id: path, source: read.value };
      if (read.error.code !== 'not_found') getOrThrow(read);
    }
    if (refusal) throw new Error(refusal);
    const available =
      (await this.list(domains, undefined, access, 0)).map((entry) => entry.specifier).join(', ') || 'none';
    throw new Error(`Unknown script "${specifier}". Available: ${available}.`);
  }

  async list(
    domains?: readonly string[],
    limit = DEFAULT_LIST_LIMIT,
    access?: CodemodeScriptsAccess,
    descriptionLimit = DEFAULT_LIST_LIMIT,
  ): Promise<CodemodeScriptEntry[]> {
    const fs = this.options.fs();
    if (!fs) return [];
    const cap = Math.trunc(Math.min(limit, DEFAULT_LIST_LIMIT));
    if (!(cap > 0)) return [];
    const found: { specifier: string; path: string }[] = [];
    // As in resolve, the first visible copy wins when a domain has multiple folders.
    const seen = new Set<string>();
    const collect = (names: string[], directory: string, prefix: string) => {
      for (const name of names) {
        const specifier = `${prefix}${name.slice(0, -EXTENSION.length)}`;
        const path = `${directory}/${name}`;
        if (seen.has(specifier) || this.pathRefusal(path, access)) continue;
        seen.add(specifier);
        found.push({ specifier, path });
        if (found.length === cap) break;
      }
    };
    for (const source of this.sources(domains, access)) {
      // A broken plugin folder lists nothing rather than hiding every other domain's scripts.
      const names = await this.names(fs, source.directory).catch(async () => {
        await this.options.run(Effect.logWarning('Could not list a plugin script folder. Skipping that folder.'));
        return [];
      });
      collect(names, source.directory, `${source.domain}/`);
      if (found.length === cap) break;
    }
    const session = this.sessionDirectory();
    if (session !== undefined && found.length < cap) {
      collect((await this.names(fs, session)).reverse(), session, SESSION_PREFIX);
    }
    return this.options.run(
      Effect.forEach(
        found,
        (entry, index) =>
          index >= descriptionLimit
            ? Effect.succeed({ ...entry, description: '' })
            : Effect.promise(async () => {
                const read = await fs.readTextFile(entry.path, BACKGROUND_CONTEXT);
                return { ...entry, description: read.ok ? describeScript(read.value) : '' };
              }),
        { concurrency: 8 },
      ),
    );
  }
}
