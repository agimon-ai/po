import type { ArtifactSourceFileItem } from '../../../../../../types/artifactSource';

/** What the Approvals section knows about a live approval, keyed by its folder name. */
export type ApprovalFolderState = 'pending' | 'running' | 'approved';

export interface ApprovalFolderStatus {
  state: ApprovalFolderState;
  /** Pinned sizes by file name, so a live file that changed after the request can be flagged. */
  pinSizes?: Readonly<Record<string, number>>;
}

export interface ApprovalFolderFile {
  item: ArtifactSourceFileItem;
  name: string;
  changed: boolean;
}

export interface ApprovalFolderGroup {
  folder: string;
  title: string;
  status?: ApprovalFolderStatus;
  report?: ApprovalFolderFile;
  images: ApprovalFolderFile[];
  files: ApprovalFolderFile[];
  modifiedAt: number;
}

const IMAGE = /\.(png|jpe?g|gif|webp|svg)$/iu;
const STATE_ORDER: Record<ApprovalFolderState, number> = { pending: 0, running: 1, approved: 2 };

/** `2026-05-12-ship-the-release-ab12cd34` reads as `Ship the release`. */
export function approvalFolderTitle(folder: string): string {
  const words = folder
    .replace(/^\d{4}-\d{2}-\d{2}-/u, '')
    .replace(/-[0-9a-f]{8}$/iu, '')
    .replace(/-/gu, ' ')
    .trim();
  return words ? words.charAt(0).toUpperCase() + words.slice(1) : folder;
}

/** Groups `approvals/<folder>/<file>` items: live approvals first (waiting, running, approved), then newest. */
export function groupApprovalFolders(
  items: readonly ArtifactSourceFileItem[],
  statuses: Readonly<Record<string, ApprovalFolderStatus>>,
): ApprovalFolderGroup[] {
  const groups = new Map<string, ApprovalFolderGroup>();
  for (const item of items) {
    const match = /(?:^|\/)approvals\/([^/]+)\/(.+)$/u.exec(item.path);
    if (!match) continue;
    const [, folder, name] = match as unknown as [string, string, string];
    const status = statuses[folder];
    let group = groups.get(folder);
    if (!group) {
      group = { folder, title: approvalFolderTitle(folder), status, images: [], files: [], modifiedAt: 0 };
      groups.set(folder, group);
    }
    group.modifiedAt = Math.max(group.modifiedAt, item.modifiedAt);
    const pinned = status?.state === 'pending' ? status.pinSizes?.[name] : undefined;
    const file = { item, name, changed: pinned !== undefined && pinned !== item.size };
    if (name === 'report.html') group.report = file;
    else if (IMAGE.test(name)) group.images.push(file);
    else group.files.push(file);
  }
  const rank = (group: ApprovalFolderGroup) => (group.status ? STATE_ORDER[group.status.state] : 3);
  for (const group of groups.values()) {
    group.images.sort((a, b) => a.name.localeCompare(b.name));
    group.files.sort((a, b) =>
      a.name === 'summary.md' ? -1 : b.name === 'summary.md' ? 1 : a.name.localeCompare(b.name),
    );
  }
  return [...groups.values()].sort((a, b) => rank(a) - rank(b) || b.modifiedAt - a.modifiedAt);
}
