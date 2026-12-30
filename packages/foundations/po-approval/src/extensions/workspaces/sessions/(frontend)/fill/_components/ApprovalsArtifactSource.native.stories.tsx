import { ageLabel, FileIcon, ImageIcon, fontOf, PoNativeProvider, SectionLabel } from '@agimon-ai/po-native-components';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {
  ArtifactSourceFileItem,
  ArtifactSourceGroupProps,
  ArtifactSourceRowProps,
  ArtifactSourceTileProps,
} from '../../../../../../types/artifactSource';
import type { ApprovalFolderStatus } from '../_lib/approvalsArtifactFolders';
import { ApprovalsArtifactSourceNative } from './ApprovalsArtifactSource.native';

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

/** Stand-ins for the parts po-artifact passes in. */
function Group({ title, meta, badge, children }: ArtifactSourceGroupProps) {
  return (
    <View style={styles.group}>
      <View style={styles.groupHead}>
        <View style={styles.groupTitle}>
          <SectionLabel>{title}</SectionLabel>
          {badge ?? null}
        </View>
        {meta ? <Text style={styles.meta}>{meta}</Text> : null}
      </View>
      {children}
    </View>
  );
}

function Row({ item, label, icon, strong, badge }: ArtifactSourceRowProps) {
  const Icon = icon === undefined ? FileIcon : icon;
  return (
    <View style={styles.row}>
      {Icon ? <Icon size={16} /> : null}
      <View style={styles.rowBody}>
        <Text numberOfLines={1} style={[styles.rowLabel, strong ? styles.rowStrong : null]}>
          {label}
        </Text>
        <Text numberOfLines={1} style={styles.meta}>
          {ageLabel(item.modifiedAt, NOW)}
        </Text>
      </View>
      {badge ?? null}
    </View>
  );
}

function Tile({ label, caption }: ArtifactSourceTileProps) {
  return (
    <View style={styles.tile}>
      <View style={styles.tileImage}>
        <ImageIcon size={24} />
      </View>
      <Text numberOfLines={1} style={[styles.rowLabel, styles.rowStrong]}>
        {label}
      </Text>
      <Text numberOfLines={1} style={styles.meta}>
        {caption}
      </Text>
    </View>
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
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <ScrollView style={styles.screen} contentContainerStyle={styles.content}>
        <View style={styles.rail}>
          <SectionLabel>Approvals</SectionLabel>
          <ApprovalsArtifactSourceNative items={items} statuses={statuses} Group={Group} Row={Row} Tile={Tile} />
          {items.length === 0 ? <Text style={styles.meta}>Nothing here yet.</Text> : null}
        </View>
      </ScrollView>
    </PoNativeProvider>
  );
}

const meta = { title: 'Approval/ApprovalsArtifactSource (native)', tags: ['style-system', 'mockup', 'native'] };
export default meta;

/** A waiting request with its report, screenshots, and summary, then a running one, then decided history. */
export const Folders = { render: () => <RailTarget items={FOLDERS} statuses={STATUSES} /> };
export const FoldersDark = { render: () => <RailTarget items={FOLDERS} statuses={STATUSES} scheme="dark" /> };
/** Files edited after the request was pinned carry a calm caution badge. */
export const ChangedSinceRequest = { render: () => <RailTarget items={FOLDERS} statuses={CHANGED_STATUSES} /> };
/** No approval folders: the section renders nothing, so the rail shows only its own empty line. */
export const Empty = { render: () => <RailTarget items={[]} statuses={{}} /> };

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  content: { flexGrow: 1, padding: theme.spacing(4) },
  rail: { width: '100%', maxWidth: 420, gap: theme.spacing(3) },
  group: { gap: theme.spacing(2) },
  groupHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  groupTitle: { flexShrink: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  meta: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.xs, color: theme.colors.dim },
  row: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.panel,
  },
  rowBody: { flex: 1, minWidth: 0 },
  rowLabel: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.hi },
  rowStrong: { fontWeight: '600' },
  tile: {
    width: '48%',
    gap: theme.spacing(1),
    padding: theme.spacing(2),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.panel,
  },
  tileImage: {
    aspectRatio: 1,
    width: '100%',
    borderRadius: theme.borderRadius.sm,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.bg,
  },
}));
