/*
 * Design target: the cockpit rail's session and workspace actions on the phone, as a filmstrip.
 * The workspace + opens the new-session sheet (po-git's branch choices when git is installed),
 * and each ⋮ opens an action sheet with the cockpit's items. Mockup only.
 * Render wide: `--width 2060 --height 908`.
 */
import {
  ArrowRightIcon,
  BranchIcon,
  ChevronDownIcon,
  FolderIcon,
  fontOf,
  KebabIcon,
  PlusIcon,
  PoNativeProvider,
} from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

type Scheme = 'light' | 'dark';

/** A jade ring marking what the person taps next. */
function Tap({ children, round = false }: { children: ReactNode; round?: boolean }) {
  return <View style={styles.tap(round)}>{children}</View>;
}

function Card({
  name,
  status,
  branch,
  avatar,
  menuTap = false,
}: {
  name: string;
  status: string;
  branch?: string;
  avatar?: string;
  menuTap?: boolean;
}) {
  const menu = (
    <View style={styles.kebab}>
      <KebabIcon size={16} color="dim" />
    </View>
  );
  return (
    <View style={styles.card}>
      <View style={styles.cardHead}>
        {avatar ? (
          <View style={styles.avatar}>
            <Text style={styles.initials}>{avatar}</Text>
          </View>
        ) : null}
        <View style={styles.cardText}>
          <Text style={styles.name}>{name}</Text>
          <Text style={styles.meta}>{status}</Text>
        </View>
        {menuTap ? <Tap round>{menu}</Tap> : menu}
      </View>
      {branch ? (
        <View style={[styles.branchRow, avatar ? styles.underAvatar : null]}>
          <BranchIcon size={13} color="dim" />
          <Text style={styles.branch}>{branch}</Text>
          <Text style={styles.modified}>modified</Text>
        </View>
      ) : null}
    </View>
  );
}

function SessionsList({
  plusTap = false,
  workspaceMenuTap = false,
  sessionMenuTap = false,
  dimmed = false,
}: {
  plusTap?: boolean;
  workspaceMenuTap?: boolean;
  sessionMenuTap?: boolean;
  dimmed?: boolean;
}) {
  const plus = (
    <View style={styles.iconButton}>
      <PlusIcon size={18} color="dim" />
    </View>
  );
  const kebab = (
    <View style={styles.iconButton}>
      <KebabIcon size={16} color="dim" />
    </View>
  );
  return (
    <View style={styles.rail}>
      <View style={styles.titleRow}>
        <Text style={styles.title}>Sessions</Text>
        <View style={styles.addWorkspace}>
          <PlusIcon size={16} color="green" />
          <Text style={styles.addWorkspaceText}>Workspace</Text>
        </View>
      </View>
      <View style={styles.groupHead}>
        <FolderIcon size={16} color="dim" />
        <View style={styles.groupText}>
          <Text style={styles.groupName}>sample-site</Text>
          <Text style={styles.root} numberOfLines={1}>
            /Users/dev/workspace/sample-site
          </Text>
        </View>
        {plusTap ? <Tap round>{plus}</Tap> : plus}
        {workspaceMenuTap ? <Tap round>{kebab}</Tap> : kebab}
      </View>
      <Card name="test" status="stopped · open to wake" />
      <Card
        name="native-sim-check"
        status="done · waiting for you"
        branch="main"
        avatar="PO"
        menuTap={sessionMenuTap}
      />
      {dimmed ? <View style={styles.scrim} /> : null}
    </View>
  );
}

function Sheet({ title, children }: { title: string; children: ReactNode }) {
  return (
    <View style={styles.sheet}>
      <View style={styles.grabber} />
      <Text style={styles.sheetTitle}>{title}</Text>
      {children}
    </View>
  );
}

function ActionList({ items }: { items: readonly { label: string; danger?: boolean; hint?: string }[] }) {
  return (
    <View style={styles.list}>
      {items.map((item, index) => (
        <View key={item.label} style={[styles.item, index > 0 && styles.divider]}>
          <View style={styles.flex}>
            <Text style={styles.itemLabel(item.danger === true)}>{item.label}</Text>
            {item.hint ? <Text style={styles.meta}>{item.hint}</Text> : null}
          </View>
        </View>
      ))}
    </View>
  );
}

function NewSessionSheet() {
  return (
    <Sheet title="New session">
      <Text style={styles.sheetMeta} numberOfLines={1}>
        /Users/dev/workspace/sample-site
      </Text>
      <View style={styles.segments}>
        <Text style={styles.segmentOn}>Existing branch</Text>
        <Text style={styles.segmentOff}>New branch</Text>
        <Text style={styles.segmentOff}>No branch</Text>
      </View>
      <View style={styles.field}>
        <Text style={styles.fieldLabel}>Branch</Text>
        <View style={styles.select}>
          <Text style={styles.selectText}>feat/react-native</Text>
          <ChevronDownIcon size={14} color="dim" />
        </View>
        <Text style={styles.meta}>Po works in a new worktree on this branch.</Text>
      </View>
      <View style={styles.field}>
        <Text style={styles.fieldLabel}>Name</Text>
        <View style={styles.input}>
          <Text style={styles.placeholder}>Optional; defaults to the branch</Text>
        </View>
      </View>
      <View style={styles.primary}>
        <Text style={styles.primaryText}>Create session</Text>
      </View>
    </Sheet>
  );
}

const steps = (): readonly { title: string; caption: string; screen: ReactNode }[] => [
  {
    title: '1. + starts a session',
    caption: 'Each workspace has + and ⋮, as in the cockpit rail. "Workspace" adds a folder.',
    screen: <SessionsList plusTap />,
  },
  {
    title: '2. New session sheet',
    caption: 'With git: existing branch, new branch, or no branch. Without git, just a name. Create opens it.',
    screen: (
      <>
        <SessionsList dimmed />
        <NewSessionSheet />
      </>
    ),
  },
  {
    title: "3. A session's ⋮",
    caption: 'Plugin items first, then the cockpit\u2019s: rename, restart, remove.',
    screen: (
      <>
        <SessionsList sessionMenuTap dimmed />
        <Sheet title="native-sim-check">
          <ActionList
            items={[
              { label: 'Rename' },
              { label: 'Restart', hint: 'Reloads extensions; not while a turn runs' },
              { label: 'Remove', danger: true },
            ]}
          />
        </Sheet>
      </>
    ),
  },
  {
    title: '4. Remove asks first',
    caption: 'The same confirmation copy as the cockpit; saved history stays resumable.',
    screen: (
      <>
        <SessionsList dimmed />
        <Sheet title="Remove session">
          <Text style={styles.body}>
            This stops <Text style={styles.strong}>native-sim-check</Text> and removes it from the list. Anything it is
            running ends now, but its saved history remains available to resume.
          </Text>
          <View style={styles.danger}>
            <Text style={styles.dangerText}>Remove</Text>
          </View>
          <Text style={styles.cancel}>Cancel</Text>
        </Sheet>
      </>
    ),
  },
  {
    title: "5. A workspace's ⋮",
    caption: 'Resume a saved conversation here, open its settings, or remove the workspace.',
    screen: (
      <>
        <SessionsList workspaceMenuTap dimmed />
        <Sheet title="sample-site">
          <ActionList
            items={[
              { label: 'Resume session' },
              { label: 'Workspace settings' },
              { label: 'Remove workspace', danger: true },
            ]}
          />
        </Sheet>
      </>
    ),
  },
];

function Flow({ scheme }: { scheme: Scheme }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.strip}>
        {steps().map((step, index, all) => (
          <View key={step.title} style={styles.stepRow}>
            <View style={styles.step}>
              <Text style={styles.stepTitle}>{step.title}</Text>
              <Text style={styles.stepCaption}>{step.caption}</Text>
              <View style={styles.phone}>{step.screen}</View>
            </View>
            {index < all.length - 1 ? (
              <View style={styles.arrow}>
                <ArrowRightIcon size={24} color="faint" />
              </View>
            ) : null}
          </View>
        ))}
      </View>
    </PoNativeProvider>
  );
}

export const meta = {
  title: 'Native/Design/Session actions',
  component: Flow,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const Playground = { render: () => <Flow scheme="light" /> };
export const Dark = { render: () => <Flow scheme="dark" /> };

const PHONE_WIDTH = 360;
const PHONE_HEIGHT = 760;

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'sm' | 'base' | 'lg' | '3xl', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    flex: { flex: 1 },
    strip: {
      flexDirection: 'row',
      alignItems: 'flex-start',
      padding: theme.spacing(8),
      backgroundColor: theme.colors.deep,
    },
    stepRow: { flexDirection: 'row', alignItems: 'center' },
    step: { width: PHONE_WIDTH, gap: theme.spacing(2) },
    stepTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    stepCaption: { ...text('sm', theme.colors.dim), minHeight: 40, lineHeight: theme.lineHeightRelaxed.sm },
    arrow: { width: 48, alignItems: 'center', paddingTop: 80 },
    phone: {
      width: PHONE_WIDTH,
      height: PHONE_HEIGHT,
      marginTop: theme.spacing(2),
      borderRadius: 40,
      borderWidth: 6,
      borderColor: theme.colors.border,
      overflow: 'hidden',
    },
    rail: {
      flex: 1,
      gap: theme.spacing(1),
      padding: theme.spacing(4),
      paddingTop: theme.spacing(12),
      backgroundColor: theme.colors.rail,
    },
    titleRow: {
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingBottom: theme.spacing(4),
    },
    title: { ...text('3xl', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    addWorkspace: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(1),
      height: 32,
      paddingHorizontal: theme.spacing(3),
      borderRadius: 16,
      backgroundColor: theme.colors['tint-green'],
    },
    addWorkspaceText: { ...text('sm', theme.colors.green), fontWeight: theme.fontWeight.semibold },
    groupHead: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), paddingBottom: theme.spacing(2) },
    groupText: { flex: 1, minWidth: 0 },
    groupName: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    root: { ...text('sm', theme.colors.dim), fontFamily: fontOf(theme.fontFamily.mono) },
    iconButton: { width: 32, height: 32, alignItems: 'center', justifyContent: 'center' },
    tap: (round: boolean) => ({
      borderRadius: round ? 20 : 12,
      borderWidth: 2,
      borderColor: theme.colors.green,
      padding: 1,
    }),
    card: { gap: theme.spacing(2), padding: theme.spacing(3), borderRadius: theme.borderRadius.lg },
    cardHead: { flexDirection: 'row', alignItems: 'flex-start', gap: theme.spacing(2.5) },
    cardText: { flex: 1, minWidth: 0, gap: theme.spacing(1) },
    kebab: { width: 28, height: 28, alignItems: 'center', justifyContent: 'center' },
    avatar: {
      width: 32,
      height: 32,
      borderRadius: 16,
      alignItems: 'center',
      justifyContent: 'center',
      backgroundColor: theme.colors['tint-green'],
    },
    initials: { ...text('sm', theme.colors.green), fontWeight: theme.fontWeight.semibold },
    name: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    meta: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    underAvatar: { paddingLeft: 32 + theme.spacing(2.5) },
    branchRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
    branch: { ...text('sm', theme.colors.dim), fontFamily: fontOf(theme.fontFamily.mono) },
    modified: text('sm', theme.colors.yellow),
    scrim: { position: 'absolute', left: 0, right: 0, top: 0, bottom: 0, backgroundColor: 'rgba(0,0,0,0.35)' },
    sheet: {
      position: 'absolute',
      left: 0,
      right: 0,
      bottom: 0,
      gap: theme.spacing(3),
      paddingHorizontal: theme.spacing(4),
      paddingBottom: theme.spacing(9),
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      backgroundColor: theme.colors.rail,
    },
    grabber: {
      alignSelf: 'center',
      width: 36,
      height: 5,
      borderRadius: 3,
      marginTop: theme.spacing(2),
      backgroundColor: theme.colors.border,
    },
    sheetTitle: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold, textAlign: 'center' },
    sheetMeta: { ...text('sm', theme.colors.dim), fontFamily: fontOf(theme.fontFamily.mono), textAlign: 'center' },
    list: {
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderColor: theme.colors['border-soft'],
      overflow: 'hidden',
    },
    item: {
      minHeight: 48,
      justifyContent: 'center',
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(2.5),
    },
    divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors['border-soft'] },
    itemLabel: (danger: boolean) => ({
      ...text('base', danger ? theme.colors.red : theme.colors.hi),
      fontWeight: theme.fontWeight.medium,
    }),
    segments: {
      flexDirection: 'row',
      padding: 3,
      borderRadius: theme.borderRadius.lg,
      backgroundColor: theme.colors.deep,
    },
    segmentOn: {
      ...text('sm', theme.colors.green),
      flex: 1,
      textAlign: 'center',
      paddingVertical: theme.spacing(1.5),
      borderRadius: theme.borderRadius.md,
      backgroundColor: theme.colors['tint-green'],
      fontWeight: theme.fontWeight.semibold,
    },
    segmentOff: { ...text('sm', theme.colors.text), flex: 1, textAlign: 'center', paddingVertical: theme.spacing(1.5) },
    field: { gap: theme.spacing(1.5) },
    fieldLabel: { ...text('sm', theme.colors.hi), fontWeight: theme.fontWeight.medium },
    select: {
      minHeight: 44,
      flexDirection: 'row',
      alignItems: 'center',
      justifyContent: 'space-between',
      paddingHorizontal: theme.spacing(3),
      borderRadius: theme.borderRadius.md,
      borderWidth: 1,
      borderColor: theme.colors.border,
    },
    selectText: { ...text('base', theme.colors.hi), fontFamily: fontOf(theme.fontFamily.mono) },
    input: {
      minHeight: 44,
      justifyContent: 'center',
      paddingHorizontal: theme.spacing(3),
      borderRadius: theme.borderRadius.md,
      borderWidth: 1,
      borderColor: theme.colors.border,
      backgroundColor: theme.colors.deep,
    },
    placeholder: text('base', theme.colors.faint),
    primary: {
      alignItems: 'center',
      paddingVertical: theme.spacing(3),
      borderRadius: theme.borderRadius.md,
      backgroundColor: theme.colors.green,
    },
    primaryText: { ...text('base', theme.colors['on-selected']), fontWeight: theme.fontWeight.semibold },
    body: { ...text('base', theme.colors.text), lineHeight: theme.lineHeightRelaxed.base },
    strong: { fontWeight: theme.fontWeight.semibold, color: theme.colors.hi },
    danger: {
      alignItems: 'center',
      paddingVertical: theme.spacing(3),
      borderRadius: theme.borderRadius.md,
      backgroundColor: theme.colors.red,
    },
    dangerText: { ...text('base', theme.colors.bg), fontWeight: theme.fontWeight.semibold },
    cancel: { ...text('base', theme.colors.text), textAlign: 'center', paddingVertical: theme.spacing(2) },
  };
});
