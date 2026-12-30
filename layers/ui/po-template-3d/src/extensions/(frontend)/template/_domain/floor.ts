// One snapshot per qualified workspace. Slot indices are spatial, not shortcuts.
export function assignFloor(
  creationOrder: readonly string[],
  previous: readonly (string | null)[],
  railShortcutOrder: readonly string[],
) {
  const waiting = new Set(creationOrder);
  const desks = Array.from({ length: 8 }, (_, slot) => {
    const id = previous[slot];
    return id && waiting.delete(id) ? id : null;
  });
  const arrivals = [...waiting];
  let next = 0;
  for (const [slot, id] of desks.entries()) if (id === null && next < arrivals.length) desks[slot] = arrivals[next++]!;
  const digits = new Map(railShortcutOrder.slice(0, 9).map((id, index) => [id, index + 1]));
  return { desks, overflow: arrivals.slice(next), digits };
}

export interface DrawerCheckpoint {
  route: string;
  scrollTop: number;
  triggerId: string;
}
export function restoreDrawer(checkpoint: DrawerCheckpoint, available: ReadonlySet<string>, headingId: string) {
  const { route, scrollTop, triggerId } = checkpoint;
  return { route, scrollTop, focusId: available.has(triggerId) ? triggerId : headingId };
}
