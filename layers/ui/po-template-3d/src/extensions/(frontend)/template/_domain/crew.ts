interface CrewMember {
  /** Names of the work under this member, so a search for a workflow finds who runs it. */
  readonly keywords?: readonly string[];
  id: string;
  name: string;
  status: string;
  profileName?: string;
}

/** Retain stable ids even for repeated profiles, General and overflow sessions. */
export function searchCrew<T extends CrewMember>(stations: readonly T[], general: readonly T[], query: string) {
  const needle = query.trim().toLocaleLowerCase();
  const seen = new Set<string>();
  function matches(item: T) {
    if (seen.has(item.id)) return false;
    seen.add(item.id);
    return [item.name, item.profileName, item.status, item.id, ...(item.keywords ?? [])].some((text) =>
      text?.toLocaleLowerCase().includes(needle),
    );
  }
  return { stations: stations.filter(matches), general: general.filter(matches) };
}
