import type { ManagementCatalog, ManagementProfileSummary } from '../../../types/profileManagement';

export interface PairedComputer {
  readonly hostId: string;
  readonly label: string;
  readonly person?: { readonly issuer: string; readonly subject: string };
  readonly connected?: boolean;
}

export interface ProfileHomeRow {
  readonly key: string;
  readonly hostId: string;
  readonly hostLabel?: string;
  readonly isDefault: boolean;
  readonly profile: ManagementProfileSummary;
}

/**
 * The computers one combined Home card covers: those of the card's person, grouped the same way
 * Home groups a `combinesComputers` card. Unlinked computers join the phone's single account, or
 * each other when the phone holds several. Another person's computer is never read.
 *
 * ponytail: mirrors `homeApps.ts` and `po-space`'s `computersOfOwner` because plugins cannot import
 * each other; extract to `@agimon-ai/po-core` if a third plugin needs the same grouping.
 */
export function computersOfOwner(computers: readonly PairedComputer[], hostId: string | undefined): PairedComputer[] {
  const people = new Set(computers.flatMap((computer) => (computer.person ? [JSON.stringify(computer.person)] : [])));
  const unlinked = people.size === 1 ? [...people][0]! : 'unlinked';
  const owner = (computer: PairedComputer) => (computer.person ? JSON.stringify(computer.person) : unlinked);
  const own = computers.find((computer) => computer.hostId === hostId);
  return own ? computers.filter((computer) => owner(computer) === owner(own)) : [];
}

function isHostDefault(profile: ManagementProfileSummary, catalog: ManagementCatalog): boolean {
  return profile.isDefault || profile.name === catalog.default?.name;
}

function orderHostProfiles(catalog: ManagementCatalog): ManagementProfileSummary[] {
  const defaults: ManagementProfileSummary[] = [];
  const rest: ManagementProfileSummary[] = [];
  for (const profile of catalog.profiles) {
    if (isHostDefault(profile, catalog)) defaults.push(profile);
    else rest.push(profile);
  }
  return [...defaults, ...rest];
}

/**
 * Build up to `limit` preview rows across the owner's computers, taking one profile from each
 * computer in turn (defaults first) so every computer appears. Same-name profiles on different
 * computers stay separate rows keyed by `hostId:name`.
 */
export function profileHomeRows(
  hosts: readonly PairedComputer[],
  catalogs: Readonly<Record<string, ManagementCatalog | undefined>>,
  limit = 3,
): ProfileHomeRow[] {
  if (limit <= 0) return [];
  const multiHost = hosts.length > 1;
  const queues = hosts.flatMap((host) => {
    const catalog = catalogs[host.hostId];
    if (!catalog || catalog.profiles.length === 0) return [];
    return [{ host, catalog, profiles: orderHostProfiles(catalog) }];
  });
  const rows: ProfileHomeRow[] = [];
  for (let round = 0; rows.length < limit; round++) {
    let added = false;
    for (const { host, catalog, profiles } of queues) {
      const profile = profiles[round];
      if (!profile) continue;
      added = true;
      rows.push({
        key: `${host.hostId}:${profile.name}`,
        hostId: host.hostId,
        hostLabel: multiHost ? host.label : undefined,
        isDefault: isHostDefault(profile, catalog),
        profile,
      });
      if (rows.length >= limit) break;
    }
    if (!added) break;
  }
  return rows;
}
