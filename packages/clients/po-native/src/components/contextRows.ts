import { t } from '@agimon-ai/po-core/native';
import { type ContextGroup, ownersOf } from '@agimon-ai/po-web-dashboard/core';

type Owner = ReturnType<typeof ownersOf>[number];
export type ContextRow =
  | { kind: 'group'; key: string; group: ContextGroup; open: boolean }
  | { kind: 'owner'; key: string; owner: Owner; open: boolean }
  | { kind: 'item'; key: string; item: ContextGroup['items'][number]; last: boolean }
  | { kind: 'pending'; key: string; detail: string };

/** Flatten visible disclosures, not React subtrees, so large packages remain windowed. */
export function contextRows(
  groups: readonly ContextGroup[],
  search: string,
  flipped: ReadonlySet<string>,
): ContextRow[] {
  const query = search.trim().toLowerCase();
  const matches = (value: string) => value.toLowerCase().includes(query);
  const rows: ContextRow[] = [];
  for (const group of groups) {
    if (!matches(group.label) && !group.items.some((item) => matches(item.owner) || matches(item.name))) continue;
    const key = `${group.kind}:${group.id}`;
    const open = query !== '' || !flipped.has(key);
    rows.push({ kind: 'group', key, group, open });
    if (!open) continue;
    if (group.items.length === 0) {
      rows.push({
        kind: 'pending',
        key: `${key}/pending`,
        detail: group.detail || t('native.context.noTools', 'No tools or skills reported'),
      });
      continue;
    }
    for (const owner of ownersOf(group)) {
      const items = owner.items.filter((item) => matches(group.label) || matches(owner.owner) || matches(item.name));
      if (items.length === 0) continue;
      const ownerKey = `${key}/${owner.owner}`;
      const ownerOpen = query !== '' || owner.items.length > 1 !== flipped.has(ownerKey);
      rows.push({ kind: 'owner', key: ownerKey, owner, open: ownerOpen });
      if (ownerOpen) {
        items.forEach((item, index) =>
          rows.push({
            kind: 'item',
            key: `${ownerKey}/${item.itemKind}:${item.name}`,
            item,
            last: index === items.length - 1,
          }),
        );
      }
    }
  }
  return rows;
}
