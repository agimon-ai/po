/**
 * Virtual files for story bundles.
 *
 * DESIGN PATTERNS:
 * - Vite runs with an empty root; generated inputs (build HTML, wrapper CSS) and per-render
 *   snapshots of declared sources (story, root component) are served from one SQLite file
 * - One store per dev-server run or static build; its owner disposes it
 *
 * AVOID:
 * - Writing generated inputs into the Vite root: Vite's dependency scan and Tailwind's
 *   source scan read everything there, so past renders grow every new one
 */

import {
  requireStyleSystemHost,
  requireStyleSystemSqlite,
  type StyleSystemHost,
  type StyleSystemSqliteDatabase,
  type StyleSystemSqliteStatement,
} from '../host';
import type { Plugin } from 'vite';

const DATABASE_FILE = 'inputs.db';
const VIRTUAL_FILES_PLUGIN_NAME = 'style-system-virtual-files';
const ID_QUERY_PATTERN = /[?#].*$/;
/** Vite derives these modules (inline HTML scripts and styles) itself; answering them with the stored HTML breaks the build */
const HTML_PROXY_QUERY_PATTERN = /[?&]html-proxy\b/;
const CSS_COMMENT_PATTERN = /(\/\*[\s\S]*?\*\/)/;
const RELATIVE_DIRECTIVE_PATTERN = /(@(?:import|source|plugin|config|reference)\s+(?:not\s+)?)(['"])(\.\.?\/[^'"]*)\2/g;
const RELATIVE_SOURCE_FUNCTION_PATTERN = /(source\(\s*)(['"])(\.\.?\/[^'"]*)\2/g;
const RELATIVE_URL_PATTERN = /url\(\s*(['"]?)(\.\.?\/[^'")]*)\1\s*\)/g;

export class VirtualFileStore {
  private readonly putStatement: StyleSystemSqliteStatement;
  private readonly getStatement: StyleSystemSqliteStatement;
  private readonly evictStatement: StyleSystemSqliteStatement;

  private constructor(
    readonly dir: string,
    private readonly db: StyleSystemSqliteDatabase,
    private readonly host: StyleSystemHost,
  ) {
    this.putStatement = db.prepare('INSERT OR REPLACE INTO files (path, render_id, content) VALUES (?, ?, ?)');
    this.getStatement = db.prepare('SELECT content FROM files WHERE path = ?');
    this.evictStatement = db.prepare('DELETE FROM files WHERE render_id = ?');
  }

  static async open(dir: string, host?: StyleSystemHost): Promise<VirtualFileStore> {
    const resolvedHost = requireStyleSystemHost(host, 'VirtualFileStore');
    const sqlite = requireStyleSystemSqlite(resolvedHost, 'VirtualFileStore');
    await resolvedHost.fs.mkdir(dir, { recursive: true });
    const db = sqlite.open(resolvedHost.path.join(dir, DATABASE_FILE));
    db.exec(
      'CREATE TABLE IF NOT EXISTS files (path TEXT PRIMARY KEY, render_id TEXT NOT NULL, content TEXT NOT NULL) STRICT',
    );
    return new VirtualFileStore(dir, db, resolvedHost);
  }

  /** Stores a file for one render. Returns true when the content changed, so cached modules can be invalidated. */
  put(filePath: string, renderId: string, content: string): boolean {
    const changed = this.get(filePath) !== content;
    this.putStatement.run(filePath, renderId, content);
    return changed;
  }

  get(filePath: string): string | undefined {
    const row = this.getStatement.get(filePath) as { content: string } | undefined;
    return row?.content;
  }

  /** Drops the rows a render still owns; rows a later render rewrote stay. */
  evict(renderId: string): void {
    this.evictStatement.run(renderId);
  }

  async dispose(): Promise<void> {
    if (this.db.isOpen) this.db.close();
    await this.host.fs.rm(this.dir, { recursive: true, force: true });
  }
}

/**
 * Serves stored files to Vite. Real paths (snapshotted sources) resolve as usual and only load
 * from the store; generated files under the empty root do not exist on disk, so they resolve here.
 */
export function createVirtualFilesPlugin(store: VirtualFileStore, root: string, host?: StyleSystemHost): Plugin {
  const { path } = requireStyleSystemHost(host, 'createVirtualFilesPlugin');
  return {
    name: VIRTUAL_FILES_PLUGIN_NAME,
    enforce: 'pre',
    resolveId(source: string): string | undefined {
      const file = source.replace(ID_QUERY_PATTERN, '');
      if (!file.startsWith('/')) return undefined;
      const candidate = file.startsWith(root) ? file : path.join(root, file);
      return store.get(candidate) === undefined ? undefined : `${candidate}${source.slice(file.length)}`;
    },
    load(id: string): string | undefined {
      if (HTML_PROXY_QUERY_PATTERN.test(id)) return undefined;
      return store.get(id.replace(ID_QUERY_PATTERN, ''));
    },
  };
}

/**
 * Inlines a stylesheet into a wrapper in another folder: relative directives become absolute
 * and relative url() values are rebased onto the wrapper folder. Comments are left untouched.
 */
export function flattenCss(css: string, fromDir: string, wrapperDir: string, host?: StyleSystemHost): string {
  const { path } = requireStyleSystemHost(host, 'flattenCss');
  const absolute = (prefix: string, quote: string, relative: string) =>
    `${prefix}${quote}${path.resolve(fromDir, relative)}${quote}`;
  return css
    .split(CSS_COMMENT_PATTERN)
    .map((part, index) =>
      index % 2 === 1
        ? part
        : part
            .replace(RELATIVE_DIRECTIVE_PATTERN, (_match, prefix: string, quote: string, relative: string) =>
              absolute(prefix, quote, relative),
            )
            .replace(RELATIVE_SOURCE_FUNCTION_PATTERN, (_match, prefix: string, quote: string, relative: string) =>
              absolute(prefix, quote, relative),
            )
            .replace(RELATIVE_URL_PATTERN, (_match, quote: string, relative: string) => {
              const rebased = path.relative(wrapperDir, path.resolve(fromDir, relative)).split(path.sep).join('/');
              return `url(${quote}${rebased}${quote})`;
            }),
    )
    .join('');
}
