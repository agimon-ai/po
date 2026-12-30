/** Every host path a native sandbox profile names. All real, validated paths (see `assertSandboxPaths`). */
export interface SystemProfileInput {
  /** The workspace root, read-write. */
  readonly root: string;
  /** The sandbox Po home `P`, read-write. */
  readonly sandboxDir: string;
  /** The host Artifacts shelf, read-write. */
  readonly shelf: string;
  /** macOS only: the short owner-only Unix socket directory, read-write. */
  readonly socketDir?: string;
  /** The workspace's own token file, read-only. */
  readonly tokenFile: string;
  readonly nodePath: string;
  readonly installRoot: string;
  /** The hub's port, which a macOS sandbox may never bind. */
  readonly hubPort: number;
  readonly homeDirectory: string;
  readonly poHome: string;
  readonly agentDir: string;
  /** Seed file names copied into `P`, which the sandbox reads but may not write. */
  readonly seedFiles: readonly string[];
  /** Further provider-owned directories under the Po home, read-write (the unkernel runner's cache and disk). */
  readonly extraWritable?: readonly string[];
}

/** The launch inside a bwrap sandbox. */
export interface BwrapLaunch {
  readonly command: string;
  readonly args: readonly string[];
  /** The whole environment the sandbox sees; bwrap starts from an empty one. */
  readonly env: Readonly<Record<string, string>>;
}
