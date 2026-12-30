import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
/*
 * Plain CSF objects; the style-system renderer resolves the default export by
 * shape. Group, Row, and Tile here are stand-ins for the parts po-artifact passes in.
 */
import { ageLabel, FileIcon, ImageIcon } from '@agimon-ai/po-web-components';

import type {
  ArtifactSourceFileItem,
  ArtifactSourceGroupProps,
  ArtifactSourceRowProps,
  ArtifactSourceTileProps,
} from '../../../../../../types/artifactSource';
import type { ApprovalFolderStatus } from '../_lib/approvalsArtifactFolders';
import { ApprovalsArtifactSource } from './ApprovalsArtifactSource';

const NOW = Date.UTC(2026, 4, 12, 15, 0);
const minutes = (count: number) => NOW - count * 60_000;
const item = (folder: string, name: string, size: number, age: number) => ({
  path: `approvals/${folder}/${name}`,
  name,
  size,
  modifiedAt: minutes(age),
});

const RELEASE = '2026-05-12-ship-the-release-ab12cd34';
const MIGRATION = '2026-05-12-run-the-billing-migration-77e01f2a';
const CLEANUP = '2026-05-11-remove-stale-branches-0c9d4b11';
const FOLDERS = [
  item(CLEANUP, 'summary.md', 1_204, 1_500),
  item(CLEANUP, 'branches.txt', 3_310, 1_510),
  item(MIGRATION, 'summary.md', 980, 42),
  item(MIGRATION, 'plan.sql', 6_420, 44),
  item(RELEASE, 'summary.md', 1_512, 6),
  item(RELEASE, 'report.html', 42_380, 6),
  item(RELEASE, 'checkout-before.png', 214_000, 8),
  item(RELEASE, 'checkout-after.png', 221_500, 8),
  item(RELEASE, 'changelog.md', 2_140, 9),
];
const STATUSES = {
  [RELEASE]: { state: 'pending', pinSizes: { 'report.html': 42_380, 'changelog.md': 2_140 } },
  [MIGRATION]: { state: 'running' },
} as const;
/** The changelog and report were edited after the request was pinned. */
const CHANGED_STATUSES = {
  ...STATUSES,
  [RELEASE]: { state: 'pending', pinSizes: { 'report.html': 40_112, 'changelog.md': 1_870 } },
} as const;

function Group({ title, meta, badge, children }: ArtifactSourceGroupProps) {
  return (
    <section className="flex flex-col gap-2">
      <h3 className="flex items-baseline gap-2 text-base font-semibold text-po-hi">
        <span className="min-w-0 flex-1 truncate">{title}</span>
        {badge ? <span className="shrink-0 self-center text-sm font-normal">{badge}</span> : null}
        {meta ? <span className="text-sm font-normal text-po-dim">{meta}</span> : null}
      </h3>
      {children}
    </section>
  );
}

function Row({ item, label, icon: RowIcon = FileIcon, strong = false, badge }: ArtifactSourceRowProps) {
  return (
    <div className="flex h-11 items-center gap-3 rounded-md px-3">
      {RowIcon ? <RowIcon aria-hidden className="size-4 shrink-0 text-po-dim" /> : null}
      <span className={`min-w-0 flex-1 truncate text-base text-po-hi ${strong ? 'font-semibold' : ''}`}>{label}</span>
      {badge}
      <span className="text-sm text-po-dim">{ageLabel(item.modifiedAt, NOW)}</span>
    </div>
  );
}

function Tile({ caption }: ArtifactSourceTileProps) {
  return (
    <div className="flex min-w-0 flex-col gap-1">
      <div className="flex aspect-[4/3] w-full items-center justify-center rounded-md border border-po-border bg-po-bg">
        <ImageIcon aria-hidden className="size-6 text-po-dim" />
      </div>
      <span className="truncate text-sm text-po-dim">{caption}</span>
    </div>
  );
}

function RailTarget({
  items,
  statuses,
  scheme = 'light',
}: {
  items: readonly ArtifactSourceFileItem[];
  statuses: Readonly<Record<string, ApprovalFolderStatus>>;
  scheme?: 'light' | 'dark';
}) {
  return (
    <div
      ref={(node) => {
        if (node) applyTheme(builtinTheme(scheme === 'dark' ? 'po-nord-dark' : 'po-one-light')!, node);
      }}
      className="min-h-screen w-screen bg-po-bg p-6 font-sans text-po-text"
    >
      <div className="flex max-w-sm flex-col gap-3 rounded-lg border border-po-border bg-po-panel p-4">
        <h2 className="text-sm font-semibold text-po-dim">Approvals</h2>
        <ApprovalsArtifactSource items={items} statuses={statuses} Group={Group} Row={Row} Tile={Tile} />
        {items.length === 0 ? <p className="text-sm text-po-dim">Nothing here yet.</p> : null}
      </div>
    </div>
  );
}

const meta = { title: 'Approval/ApprovalsArtifactSource', tags: ['style-system', 'mockup'] };
export default meta;

/** A waiting request with its report, screenshots, and summary, then a running one, then decided history. */
export const Folders = { render: () => <RailTarget items={FOLDERS} statuses={STATUSES} /> };
export const FoldersDark = { render: () => <RailTarget items={FOLDERS} statuses={STATUSES} scheme="dark" /> };
/** Files edited after the request was pinned carry a calm caution badge. */
export const ChangedSinceRequest = { render: () => <RailTarget items={FOLDERS} statuses={CHANGED_STATUSES} /> };
/** No approval folders: the section renders nothing, so the rail shows only its own empty line. */
export const Empty = { render: () => <RailTarget items={[]} statuses={{}} /> };
