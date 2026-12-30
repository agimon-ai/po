export interface LabeledHost {
  readonly hostId: string;
  readonly label: string;
}

const MIN_DISAMBIGUATION_PREFIX = 6;

function uniqueHostPrefix(hostId: string, peers: readonly string[]): string {
  if (hostId.length <= MIN_DISAMBIGUATION_PREFIX) return hostId;
  for (let len = MIN_DISAMBIGUATION_PREFIX; len < hostId.length; len += 1) {
    const prefix = hostId.slice(0, len);
    if (peers.every((other) => other === hostId || other.slice(0, len) !== prefix)) {
      return prefix;
    }
  }
  return hostId;
}

/**
 * Disambiguates computers that share a display label by appending the shortest unique
 * `hostId` prefix starting at 6 characters (or the full `hostId` when shorter).
 */
export function disambiguateHostLabels(hosts: readonly LabeledHost[]): ReadonlyMap<string, string> {
  const byHostId = new Map<string, string>();
  const groups = new Map<string, LabeledHost[]>();

  for (const host of hosts) {
    if (byHostId.has(host.hostId)) continue;
    byHostId.set(host.hostId, host.label);
    const key = host.label.trim();
    const list = groups.get(key);
    if (list) list.push(host);
    else groups.set(key, [host]);
  }

  const result = new Map<string, string>();
  for (const group of groups.values()) {
    if (group.length <= 1) {
      const only = group[0];
      if (only) result.set(only.hostId, only.label);
      continue;
    }
    const peerIds = group.map((h) => h.hostId);
    for (const host of group) {
      const suffix = uniqueHostPrefix(host.hostId, peerIds);
      result.set(host.hostId, `${host.label} (${suffix})`);
    }
  }

  return result;
}
