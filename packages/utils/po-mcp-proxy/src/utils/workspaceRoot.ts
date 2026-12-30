/**
 * Workspace Root Discovery
 *
 * DESIGN PATTERNS:
 * - Pure path walk with no I/O beyond existence checks, so any layer may use it
 *
 * CODING STANDARDS:
 * - Resolve to an absolute path, so two spellings of one workspace never disagree
 *
 * AVOID:
 * - Treating the process working directory as the workspace: a session started in
 *   a subdirectory belongs to the same workspace as one started at its root
 */

import { type ProxyHostService, requireProxyHost } from '../host';

const WORKSPACE_MARKERS = ['pnpm-workspace.yaml', 'nx.json', '.git'];

/**
 * Find the workspace a path belongs to by walking up for a marker file.
 *
 * Distinct checkouts of one repository resolve to distinct roots, which is what
 * makes the result usable as an identity for per-workspace resources.
 * @param startPath - Where to begin the walk
 * @param host - Injected filesystem/path host service
 * @returns The workspace root, or the working directory when no marker is found
 */
export async function resolveWorkspaceRoot(startPath?: string, host?: ProxyHostService): Promise<string> {
  const { fs, path, process: proc } = requireProxyHost(host);
  const resolvedStartPath = startPath ?? (proc.env.PROJECT_PATH || proc.cwd());
  let current = path.resolve(resolvedStartPath);

  while (true) {
    for (const marker of WORKSPACE_MARKERS) {
      try {
        await fs.access(path.join(current, marker));
        return current;
      } catch {
        // An absent or inaccessible marker does not identify a workspace.
        continue;
      }
    }

    const parent = path.dirname(current);
    if (parent === current) {
      return path.resolve(resolvedStartPath);
    }

    current = parent;
  }
}
