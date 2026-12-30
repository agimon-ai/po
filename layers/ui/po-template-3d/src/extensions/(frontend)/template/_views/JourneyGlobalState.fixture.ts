export type Host = 'Office Mac' | 'Travel Mac';
export interface RequestItem {
  host: Host;
  session: string;
  name: string;
  kind: 'approval' | 'question';
  id: string;
  revision: number;
  summary: string;
  preview?: string;
}
export function pointer(item: RequestItem) {
  return JSON.stringify([item.host, 'Outback', item.session, item.kind, item.id]);
}
const build: RequestItem = {
  host: 'Office Mac',
  session: 'tuck',
  name: 'Build',
  kind: 'approval',
  id: 'B',
  revision: 3,
  summary: 'Allow Build to save the camp preview?',
};
export function uniqueRequests(rows: readonly RequestItem[]) {
  const latest = new Map<string, RequestItem>();
  for (const row of rows) {
    const key = pointer(row);
    if ((latest.get(key)?.revision ?? -1) < row.revision) latest.set(key, row);
  }
  return [...latest.values()];
}
export const requests = uniqueRequests([
  { ...build, session: 'mira', name: 'Design review', id: 'A', summary: 'Allow Design review to read the camp notes?' },
  { ...build, preview: 'camp-dusk-v3' },
  { ...build, revision: 2 },
  { ...build, kind: 'question', summary: 'Which lighting should the next preview use?' },
  { ...build, host: 'Travel Mac', session: 'pip', name: 'Pip', summary: 'Allow Pip to read the travel notes?' },
]);
export const evidence = {
  pointer: pointer(build),
  preview: 'camp-dusk-v3',
  revision: 3,
  path: 'previews/camp.png',
  impact: 'Replaces the previous preview.',
};
export function findRequest(items: readonly RequestItem[], key: string) {
  return items.find((item) => pointer(item) === key);
}
export const checks = [
  'Current',
  'Missing evidence',
  'Changed evidence',
  'Stale revision',
  'Revoked access',
  'Offline',
  'Resolved elsewhere',
] as const;
export type Check = (typeof checks)[number];
export function decisionAllowed(items: readonly RequestItem[], item: RequestItem, check: Check, inspected: boolean) {
  const current = findRequest(items, pointer(item));
  if (check !== 'Current' || current?.revision !== item.revision || current.summary !== item.summary) return false;
  return (
    pointer(item) !== evidence.pointer ||
    (inspected &&
      item.revision === evidence.revision &&
      current.preview === evidence.preview &&
      item.preview === evidence.preview)
  );
}

export type Target = 'Office Mac' | 'Outback';
export type Layout = 'Elegant' | 'Outback' | 'Inherit';
export type Defaults = Record<Target, Layout>;
export function saveLayout(previous: Defaults, target: Target, value: Layout) {
  const affectsLaunch = target === 'Outback' || previous.Outback === 'Inherit';
  const defaults = { ...previous, [target]: value };
  const launch = defaults.Outback === 'Inherit' ? defaults['Office Mac'] : defaults.Outback;
  return {
    defaults,
    notice:
      target +
      ' saved: ' +
      value +
      '. ' +
      (affectsLaunch ? 'Launch checked: ' + launch + '.' : 'Running layout unchanged: Outback.'),
  };
}
