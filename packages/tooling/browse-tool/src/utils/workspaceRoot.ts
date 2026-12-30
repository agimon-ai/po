import type { Path } from 'effect';

export const BROWSE_TOOL_WORKSPACE_ROOT_ENV = 'BROWSE_TOOL_WORKSPACE_ROOT';
export const BROWSE_TOOL_ALLOW_GLOBAL_HTTP_REUSE_ENV = 'BROWSE_TOOL_ALLOW_GLOBAL_HTTP_REUSE';

const WORKSPACE_MARKERS = ['pnpm-workspace.yaml', 'nx.json', '.git'];

export interface WorkspaceRootFs {
  existsSync(path: string): boolean;
}

let boundWorkspaceRootFs: WorkspaceRootFs | undefined;

/** Bind synchronous workspace-marker existence checks from the host filesystem. */
export function bindWorkspaceRootFs(fs: WorkspaceRootFs): void {
  boundWorkspaceRootFs = fs;
}

export interface ResolveWorkspaceRootOptions {
  startPath?: string;
  cwd?: string;
  argv?: string[];
  env?: Readonly<Record<string, string | undefined>>;
  fs?: WorkspaceRootFs;
}

function extractWorkspaceRootArg(argv: string[] = []): string | undefined {
  for (let index = 0; index < argv.length; index += 1) {
    const arg = argv[index];
    if (arg === '--workspace-root') {
      return argv[index + 1];
    }
    if (arg.startsWith('--workspace-root=')) {
      return arg.slice('--workspace-root='.length);
    }
  }
  return undefined;
}

function normalizeRoot(input: string, paths: Pick<Path.Path, 'resolve'>): string {
  return paths.resolve(input);
}

export function resolveWorkspaceRoot(
  options: ResolveWorkspaceRootOptions = {},
  paths: Pick<Path.Path, 'resolve' | 'join' | 'dirname'>,
): string {
  const env = options.env ?? {};
  const explicitRoot = extractWorkspaceRootArg(options.argv) ?? env[BROWSE_TOOL_WORKSPACE_ROOT_ENV];
  if (explicitRoot && explicitRoot.trim().length > 0) {
    return normalizeRoot(explicitRoot, paths);
  }

  const fs = options.fs ?? boundWorkspaceRootFs;
  if (!fs) {
    throw new Error('resolveWorkspaceRoot requires WorkspaceRootFs to be provided or bound from composition.');
  }

  const baseStartPath = options.startPath ?? options.cwd ?? '.';
  let current = paths.resolve(baseStartPath);

  while (true) {
    for (const marker of WORKSPACE_MARKERS) {
      // sync: createBrowseRuntime's externally consumed synchronous factory needs this root during construction.
      if (fs.existsSync(paths.join(current, marker))) {
        return current;
      }
    }
    const parent = paths.dirname(current);
    if (parent === current) {
      return paths.resolve(baseStartPath);
    }
    current = parent;
  }
}

export function setWorkspaceRootEnv(
  root: string,
  paths: Pick<Path.Path, 'resolve'>,
  env?: Record<string, string | undefined>,
): string {
  const resolvedRoot = normalizeRoot(root, paths);
  if (env) {
    env[BROWSE_TOOL_WORKSPACE_ROOT_ENV] = resolvedRoot;
  }
  return resolvedRoot;
}

export function allowGlobalHttpReuse(env: Readonly<Record<string, string | undefined>> = {}): boolean {
  return env[BROWSE_TOOL_ALLOW_GLOBAL_HTTP_REUSE_ENV] === '1';
}
