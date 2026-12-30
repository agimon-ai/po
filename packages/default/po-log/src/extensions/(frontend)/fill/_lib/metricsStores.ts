export interface MetricsStoreGroup<Host> {
  /** The host whose report is drawn for the whole group. */
  readonly lead: Host;
  readonly hosts: readonly Host[];
}

/**
 * Groups hosts that reported the same store, keeping their order.
 *
 * A host with no known store stands alone: matching numbers do not prove shared data. The preferred host leads
 * its group, because it is the one whose settings can be opened.
 */
export function groupByMetricsStore<Host extends { readonly hostId: string }>(
  hosts: readonly Host[],
  stores: Readonly<Record<string, string | undefined>>,
  preferredHostId?: string,
): MetricsStoreGroup<Host>[] {
  const groups = new Map<string, Host[]>();
  for (const host of hosts) {
    const store = stores[host.hostId];
    const key = store === undefined ? `host:${host.hostId}` : `store:${store}`;
    const group = groups.get(key);
    if (group === undefined) groups.set(key, [host]);
    else group.push(host);
  }
  return [...groups.values()].map((members) => ({
    lead: members.find(({ hostId }) => hostId === preferredHostId) ?? members[0]!,
    hosts: members,
  }));
}
