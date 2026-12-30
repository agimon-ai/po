import type { PoWorkspaceInfo, PoWorkspaceRegistry, PoWorkspaceSelector } from '../../schemas/workspaceRegistry';

/** Adapts the host's existing inventory without owning persistence or loading configuration. */
export function createPoWorkspaceRegistry(
  read: () => readonly PoWorkspaceInfo[] | Promise<readonly PoWorkspaceInfo[]>,
): PoWorkspaceRegistry {
  const list = async () => structuredClone(await read());
  return {
    list,
    async resolve(selector: PoWorkspaceSelector) {
      if (typeof selector !== 'object' || selector === null || Array.isArray(selector)) {
        throw new Error('Workspace lookup requires exactly one of id, name, path or alias.');
      }
      const entries = Object.entries(selector);
      const [key, value] = entries[0] ?? [];
      if (
        entries.length !== 1 ||
        !['id', 'name', 'path', 'alias'].includes(key ?? '') ||
        typeof value !== 'string' ||
        !value.trim()
      ) {
        throw new Error('Workspace lookup requires exactly one non-empty id, name, path or alias.');
      }
      const field = (key === 'path' ? 'root' : key) as 'id' | 'name' | 'root' | 'alias';
      const candidates = (await list()).filter((workspace) => workspace[field] === value);
      if (candidates.length === 0) return { status: 'missing' };
      if (candidates.length === 1) return { status: 'found', workspace: candidates[0]! };
      return { status: 'ambiguous', candidates };
    },
  };
}
