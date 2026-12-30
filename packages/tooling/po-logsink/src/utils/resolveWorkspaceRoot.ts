const WORKSPACE_MARKERS = ['pnpm-workspace.yaml', 'nx.json', '.git'];

export interface WorkspaceRootPath {
  basename(filePath: string): string;
  dirname(filePath: string): string;
  join(...segments: string[]): string;
  resolve(...segments: string[]): string;
}

export interface WorkspaceRootHost {
  readonly cwd: () => string;
  readonly existsSync: (filePath: string) => boolean;
  readonly tmpdir: () => string;
  readonly path: WorkspaceRootPath;
}

function requireWorkspaceRootHost(host: WorkspaceRootHost | undefined): WorkspaceRootHost {
  if (!host) {
    throw new Error('WorkspaceRootHost must be provided to resolve workspace paths.');
  }

  return host;
}

export function resolveWorkspaceRoot(startPath?: string, host?: WorkspaceRootHost): string {
  const resolvedHost = requireWorkspaceRootHost(host);
  let current = resolvedHost.path.resolve(startPath ?? resolvedHost.cwd());

  while (true) {
    for (const marker of WORKSPACE_MARKERS) {
      if (resolvedHost.existsSync(resolvedHost.path.join(current, marker))) {
        return current;
      }
    }

    const parent = resolvedHost.path.dirname(current);
    if (parent === current) {
      return resolvedHost.cwd();
    }

    current = parent;
  }
}

export function resolveDefaultDbPath(startPath?: string, host?: WorkspaceRootHost): string {
  const resolvedHost = requireWorkspaceRootHost(host);
  const workspaceRoot = resolveWorkspaceRoot(startPath, resolvedHost);
  const worktreeName = resolvedHost.path.basename(workspaceRoot);
  return resolvedHost.path.join(resolvedHost.tmpdir(), 'po-logsink', worktreeName, 'session.db');
}
