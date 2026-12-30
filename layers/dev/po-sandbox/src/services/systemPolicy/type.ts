/** The host paths a native sandbox profile names besides the workspace root. All real paths. */
export interface SandboxPaths {
  readonly poHome: string;
  readonly agentDir: string;
  readonly homeDirectory: string;
  readonly shelf: string;
  readonly socketDir?: string;
}
