/** Review settings read once per workspace; other panels may address individual sessions. */
export function reviewSettingsSessions<T extends { workspaceId?: string }>(
  hostId: string | undefined,
  list: (hostId: string) => readonly T[],
): T[] {
  if (!hostId?.trim()) return [];
  const seen = new Set<string>();
  return list(hostId).filter(({ workspaceId }) => {
    if (!workspaceId?.trim() || seen.has(workspaceId)) return false;
    seen.add(workspaceId);
    return true;
  });
}
