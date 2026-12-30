/** The private text files of the session MCP stores, over whichever files the composition root has. */
export interface SessionMcpFiles {
  /** The file's text, or undefined when it does not exist. Every other failure throws. */
  read(file: string): Promise<string | undefined>;
  /**
   * Replaces the file with `text` through a temporary sibling, so a reader never sees a torn file, and
   * creates its directory. Where the host has permission bits the file is private to its owner. Throws on failure.
   */
  replace(file: string, text: string): Promise<void>;
}

/** The questions conversation setup asks about the host's directory tree. */
export interface SessionMcpDirectories {
  /** The path with every link resolved, or undefined when it does not exist. Every other failure throws. */
  resolve(directory: string): Promise<string | undefined>;
  /** Whether the path is a directory. Throws when it cannot be read, which includes a missing path. */
  isDirectory(directory: string): Promise<boolean>;
  /** Whether the path can be reached at all; a path it cannot read counts as not reachable. */
  exists(directory: string): Promise<boolean>;
}
