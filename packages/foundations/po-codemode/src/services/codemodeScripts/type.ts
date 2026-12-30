/** A reusable script as `discover` lists it. */
export interface CodemodeScriptEntry {
  /** What `await import(specifier)` takes, such as `session:exec-3` or `<domain>/<name>`. */
  readonly specifier: string;
  readonly path: string;
  /** First paragraph of the leading block comment, or the first line of code. */
  readonly description: string;
}

/** Who is asking. A remote MCP caller never sees or imports a local-only folder. */
export interface CodemodeScriptsAccess {
  readonly remote?: boolean;
}

/** Saves exec scripts in the session folder, resolves import specifiers and lists reusable scripts. */
export interface CodemodeScriptsPort {
  /** Saves an exec body as the session's next `exec-<n>.ts`; undefined when the session has no folder. */
  save(code: string): Promise<{ readonly specifier: string; readonly path: string } | undefined>;
  /** Saves full console output in the session folder when available. */
  saveLog?(text: string): Promise<string | undefined>;
  /** The import specifier for a resolved path: `session:<name>` for this session's saved scripts, else the path. */
  specifierFor?(path: string): string;
  /** Loads the body behind an import specifier, restricted to `domains` and local-only folders when given. */
  resolve(
    specifier: string,
    domains?: readonly string[],
    access?: CodemodeScriptsAccess,
  ): Promise<{ readonly id: string; readonly source: string }>;
  /** Domain and local-only scripts first, then this session's, newest first; at most `limit` entries. Descriptions beyond `descriptionLimit` are empty. */
  list(
    domains?: readonly string[],
    limit?: number,
    access?: CodemodeScriptsAccess,
    descriptionLimit?: number,
  ): Promise<CodemodeScriptEntry[]>;
}
