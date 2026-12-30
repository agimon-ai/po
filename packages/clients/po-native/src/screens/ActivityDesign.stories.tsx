/*
 * Design target for the session's Activity, the cockpit's right rail as a phone sheet. It opens from
 * the Activity button in the conversation header, over the conversation, at a large detent.
 * Mockup only: nothing here is wired, and runtime code never imports it.
 */
import {
  ArrowRightIcon,
  BranchIcon,
  Button,
  ChevronRightIcon,
  EditIcon,
  FileIcon,
  FolderIcon,
  fontOf,
  type IconProps,
  InfoStrip,
  LightbulbIcon,
  ImageIcon,
  PaletteIcon,
  PlayCircleIcon,
  Spinner,
  TaskIcon,
  UsersIcon,
  WorkflowIcon,
} from '@agimon-ai/po-native-components';
import { type ComponentType, type ReactNode, useState } from 'react';
import { ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { type DesignScheme, PhoneFrame } from './designFrame';

type State =
  | 'settled'
  | 'running'
  | 'step'
  | 'empty'
  | 'loading'
  | 'error'
  | 'offline'
  | 'update'
  | 'conditional'
  | 'partialError'
  | 'bareFillsError'
  | 'refreshing'
  | 'emptyWithBareFills';

interface Group {
  name: string;
  Icon: ComponentType<IconProps>;
  summary?: string;
  /** A launcher such as Style system has no status line. */
  launch?: string;
  /** Only groups that own a panel open from the heading. */
  opens: boolean;
  busy?: boolean;
  extra?: ReactNode;
}

function groups(state: State): readonly Group[] {
  // A workflow step's screen shows that step's own session, which has its agent and runners busy.
  const step = state === 'step';
  const running = state === 'running' || step;
  const ordinary: readonly Group[] = [
    {
      name: 'Agents',
      Icon: UsersIcon,
      summary: running ? '1 working' : 'Idle',
      launch: 'Launch an agent',
      opens: true,
      busy: running,
    },
    { name: 'Artifacts', Icon: FileIcon, summary: 'No artifacts yet', opens: true },
    {
      name: 'Runners',
      Icon: PlayCircleIcon,
      summary: step ? '2 running' : 'Idle',
      launch: 'Launch a runner',
      opens: true,
      busy: step,
    },
    { name: 'Style system', Icon: PaletteIcon, opens: true },
    {
      name: 'Git',
      Icon: BranchIcon,
      summary: 'Idle',
      launch: 'Create a worktree',
      opens: true,
      extra: <GitLine />,
    },
    // A live run opens the Workflow screen; with none, the card only offers to launch one.
    state === 'running'
      ? { name: 'Workflows', Icon: WorkflowIcon, summary: 'dev-fix-7 running', opens: true, busy: true }
      : { name: 'Workflows', Icon: WorkflowIcon, summary: 'Idle', launch: 'Launch a workflow', opens: false },
    { name: 'Images', Icon: ImageIcon, opens: true },
    {
      name: 'Tasks',
      Icon: TaskIcon,
      summary: running ? '2 open · 1 in progress' : 'No open tasks',
      opens: false,
      busy: running,
    },
  ];
  return state === 'conditional'
    ? [
        ...ordinary.slice(0, 1),
        { name: 'Files', Icon: FolderIcon, summary: '2 changed files', opens: false },
        ...ordinary.slice(1, 3),
        { name: 'Plan', Icon: EditIcon, summary: 'Ready for your review', opens: false },
        ...ordinary.slice(3),
      ]
    : ordinary;
}

function GitLine() {
  return (
    <View style={styles.git}>
      <Text style={styles.branch}>main</Text>
      <View style={styles.flex} />
      <Text style={styles.added}>+12</Text>
      <Text style={styles.removed}>-3</Text>
    </View>
  );
}

function GroupCard({ group, offline }: { group: Group; offline: boolean }) {
  const { Icon } = group;
  return (
    <View style={styles.card}>
      {/* Inline with the name, as the cockpit card: strong at rest, yellow while its work runs. */}
      <View style={styles.cardHead}>
        <Icon size={20} color={group.busy ? 'yellow' : 'hi'} />
        <Text style={styles.cardName}>{group.name}</Text>
        {group.opens ? <ChevronRightIcon size={16} color="faint" /> : null}
      </View>
      <View style={styles.cardBody}>
        {group.extra}
        {group.summary || group.launch ? (
          <View style={styles.cardFoot}>
            {group.summary ? <Text style={styles.summary(group.busy === true)}>{group.summary}</Text> : null}
            {group.launch ? (
              <View style={styles.launch} accessibilityState={{ disabled: offline }}>
                <Text style={[styles.launchText, offline && styles.disabled]}>{group.launch}</Text>
                <ArrowRightIcon size={14} color={offline ? 'dim' : 'green'} />
              </View>
            ) : null}
          </View>
        ) : null}
      </View>
    </View>
  );
}

/** The host's two faces, then any a plugin adds (po-workflow and po-author add one each). */
const HOST_FACES = ['Activity', 'Context'];
const PLUGIN_FACES = ['Workflow', 'Authoring', 'Style system'];

function ActivitySheet({ state, scheme, more = false }: { state: State; scheme?: DesignScheme; more?: boolean }) {
  const [currentState, setCurrentState] = useState(state);
  const faces = more ? [...HOST_FACES, ...PLUGIN_FACES] : HOST_FACES;
  return (
    <PhoneFrame scheme={scheme}>
      <View style={styles.backdrop}>
        <View style={styles.peek}>
          <Text style={styles.peekTitle}>rail redesign</Text>
        </View>
        <View style={styles.sheet}>
          <View style={styles.grabber} />
          <ScrollView
            horizontal
            showsHorizontalScrollIndicator={false}
            style={styles.tabsBar}
            contentContainerStyle={styles.tabs}
            accessibilityRole="tablist"
          >
            {faces.map((face) => (
              <View key={face} style={styles.tab(face === 'Activity')} accessibilityRole="tab">
                <Text style={styles.tabText(face === 'Activity')}>{face}</Text>
              </View>
            ))}
          </ScrollView>
          <ScrollView style={styles.flex} contentContainerStyle={styles.list}>
            {currentState === 'offline' ? (
              <Text style={styles.nothingText}>Po on your computer is not connected. Reconnecting.</Text>
            ) : null}
            {currentState === 'update' ? (
              <Text style={styles.ask}>This app is older than the Po server. Update Po to reconnect.</Text>
            ) : null}
            {currentState === 'step' ? <Text style={styles.scope}>diagnose step</Text> : null}
            {currentState === 'running' || currentState === 'step' ? (
              <View style={styles.banner}>
                <Spinner size="small" color="yellow" />
                <Text style={styles.bannerText}>Background work is running</Text>
              </View>
            ) : null}
            {currentState === 'partialError' || currentState === 'bareFillsError' ? (
              <InfoStrip
                message="Activity failed to load"
                actionLabel="Try again"
                onAction={() => setCurrentState('settled')}
              />
            ) : currentState === 'refreshing' ? (
              <Text style={styles.nothingText} accessibilityLiveRegion="polite">
                Refreshing activity...
              </Text>
            ) : null}
            {currentState === 'loading' ? (
              <View style={styles.nothing} accessibilityLiveRegion="polite">
                <Spinner size="small" color="green" />
                <Text style={styles.nothingTitle}>Loading activity</Text>
                <Text style={styles.nothingText}>Loading the package extensions that supervise work.</Text>
              </View>
            ) : currentState === 'error' ? (
              <View style={styles.nothing} accessibilityRole="alert">
                <Text style={styles.failure}>Activity failed to load</Text>
                <Text style={styles.nothingText}>Your session is still here. Try loading its extensions again.</Text>
                <Button variant="outline" onPress={() => setCurrentState('settled')}>
                  Retry
                </Button>
              </View>
            ) : currentState === 'empty' || currentState === 'emptyWithBareFills' ? (
              <>
                <View style={styles.nothing}>
                  <Text style={styles.nothingTitle}>Nothing supervised yet</Text>
                  <Text style={styles.nothingText}>A package's group appears here once its extension reports in.</Text>
                </View>
                <View style={styles.note}>
                  <LightbulbIcon size={14} color="dim" />
                  <Text style={styles.noteText}>
                    Each group comes from the package that owns it. Its summary line stands in until the package shows
                    more.
                  </Text>
                </View>
                {currentState === 'emptyWithBareFills' ? (
                  <View style={styles.card}>
                    <View style={styles.cardHead}>
                      <PlayCircleIcon size={20} color="hi" />
                      <Text style={styles.cardName}>Voice</Text>
                      <ChevronRightIcon size={16} color="faint" />
                    </View>
                    <View style={styles.cardBody}>
                      <View style={styles.cardFoot}>
                        <Text style={styles.summary(false)}>Ready to listen</Text>
                      </View>
                    </View>
                  </View>
                ) : null}
              </>
            ) : currentState === 'bareFillsError' ? (
              <View style={styles.card}>
                <View style={styles.cardHead}>
                  <PlayCircleIcon size={20} color="hi" />
                  <Text style={styles.cardName}>Voice</Text>
                  <ChevronRightIcon size={16} color="faint" />
                </View>
                <View style={styles.cardBody}>
                  <View style={styles.cardFoot}>
                    <Text style={styles.summary(true)}>Listening in session</Text>
                  </View>
                </View>
              </View>
            ) : (
              <>
                {groups(currentState).map((group) => (
                  <GroupCard
                    key={group.name}
                    group={group}
                    offline={currentState === 'offline' || currentState === 'update'}
                  />
                ))}
              </>
            )}
            {currentState !== 'empty' && currentState !== 'emptyWithBareFills' && currentState !== 'bareFillsError' ? (
              <View style={styles.note}>
                <LightbulbIcon size={14} color="dim" />
                <Text style={styles.noteText}>
                  Each group comes from the package that owns it. Its summary line stands in until the package shows
                  more.
                </Text>
              </View>
            ) : null}
          </ScrollView>
        </View>
      </View>
    </PhoneFrame>
  );
}

export const meta = {
  title: 'Native/Design/Activity',
  component: ActivitySheet,
  tags: ['style-system', 'mockup', 'native'],
};

export default meta;
export const Playground = { render: () => <ActivitySheet state="settled" /> };
export const Light = { render: () => <ActivitySheet state="settled" scheme="light" /> };
export const Running = { render: () => <ActivitySheet state="running" scheme="light" /> };
export const Step = { render: () => <ActivitySheet state="step" scheme="light" /> };
export const StepDark = { render: () => <ActivitySheet state="step" scheme="dark" /> };
export const MoreTabs = { render: () => <ActivitySheet state="settled" scheme="light" more /> };
export const Empty = { render: () => <ActivitySheet state="empty" scheme="light" /> };
export const Loading = { render: () => <ActivitySheet state="loading" scheme="light" /> };
export const LoadingDark = { render: () => <ActivitySheet state="loading" scheme="dark" /> };
export const Failed = { render: () => <ActivitySheet state="error" scheme="light" /> };
export const FailedDark = { render: () => <ActivitySheet state="error" scheme="dark" /> };
export const Offline = { render: () => <ActivitySheet state="offline" scheme="light" /> };
export const OfflineDark = { render: () => <ActivitySheet state="offline" scheme="dark" /> };
export const UpdateRequired = { render: () => <ActivitySheet state="update" scheme="light" /> };
export const UpdateRequiredDark = { render: () => <ActivitySheet state="update" scheme="dark" /> };
export const Conditional = { render: () => <ActivitySheet state="conditional" scheme="light" /> };
export const ConditionalDark = { render: () => <ActivitySheet state="conditional" scheme="dark" /> };
export const PartialError = { render: () => <ActivitySheet state="partialError" scheme="light" /> };
export const BareFillsError = { render: () => <ActivitySheet state="bareFillsError" scheme="light" /> };
export const RefreshingWithContent = { render: () => <ActivitySheet state="refreshing" scheme="light" /> };
export const EmptyWithBareFills = { render: () => <ActivitySheet state="emptyWithBareFills" scheme="light" /> };

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'xs' | 'sm' | 'base' | 'lg', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    flex: { flex: 1 },
    // The conversation behind the sheet, dimmed the way iOS dims under a large detent.
    backdrop: { flex: 1, backgroundColor: theme.colors.deep },
    peek: { height: 56, alignItems: 'center', justifyContent: 'center' },
    peekTitle: { ...text('lg', theme.colors.dim), fontWeight: theme.fontWeight.semibold },
    sheet: {
      flex: 1,
      borderTopLeftRadius: 28,
      borderTopRightRadius: 28,
      // A hairline keeps the sheet's edge visible in dark, where the dimmed page and the sheet are close.
      borderTopWidth: 1,
      borderLeftWidth: 1,
      borderRightWidth: 1,
      borderColor: theme.colors['border-soft'],
      backgroundColor: theme.colors.rail,
      overflow: 'hidden',
    },
    grabber: {
      alignSelf: 'center',
      width: 36,
      height: 5,
      borderRadius: 3,
      marginTop: theme.spacing(2),
      backgroundColor: theme.colors.border,
    },
    tabsBar: {
      flexGrow: 0,
      marginTop: theme.spacing(2),
      borderBottomWidth: StyleSheet.hairlineWidth,
      borderBottomColor: theme.colors['border-soft'],
    },
    tabs: { gap: theme.spacing(6), paddingHorizontal: theme.spacing(5) },
    tab: (active: boolean) => ({
      paddingTop: theme.spacing(2),
      paddingBottom: theme.spacing(3),
      borderBottomWidth: 2,
      borderBottomColor: active ? theme.colors.green : 'transparent',
    }),
    tabText: (active: boolean) => ({
      ...text('base', active ? theme.colors.hi : theme.colors.text),
      fontWeight: active ? theme.fontWeight.semibold : theme.fontWeight.medium,
    }),
    list: { gap: theme.spacing(3), padding: theme.spacing(4), paddingBottom: theme.spacing(10) },
    banner: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(2),
      borderRadius: theme.borderRadius.lg,
      backgroundColor: theme.colors['tint-yellow'],
    },
    bannerText: text('sm', theme.colors.yellow),
    card: {
      gap: theme.spacing(1.5),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(3.5),
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      // Like the cockpit rail: an outline on the rail surface, no fill.
      borderColor: theme.colors['border-soft'],
    },
    // The lines under the name start where the name does, past the 20 point icon.
    cardBody: { minWidth: 0, gap: theme.spacing(1.5), paddingLeft: 20 + theme.spacing(3) },
    cardHead: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3) },
    cardName: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.semibold, flex: 1 },
    cardFoot: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(4), flexWrap: 'wrap' },
    summary: (busy: boolean) => text('sm', busy ? theme.colors.yellow : theme.colors.dim),
    launch: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1) },
    launchText: { ...text('base', theme.colors.green), fontWeight: theme.fontWeight.medium },
    disabled: { color: theme.colors.dim },
    failure: { ...text('base', theme.colors.red), fontWeight: theme.fontWeight.semibold },
    git: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
    branch: {
      ...text('sm', theme.colors.hi),
      fontFamily: fontOf(theme.fontFamily.mono),
      fontWeight: theme.fontWeight.semibold,
    },
    added: text('sm', theme.colors.green),
    removed: text('sm', theme.colors.red),
    nothing: {
      gap: theme.spacing(1),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(5),
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderStyle: 'dashed',
      borderColor: theme.colors.border,
    },
    nothingTitle: { ...text('base', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    nothingText: text('sm', theme.colors.dim),
    // Says whose activity this is when a workflow step's screen is open, quietly.
    scope: { ...text('sm', theme.colors.dim), paddingHorizontal: theme.spacing(1) },
    // A gentle ask of the person, not a failure.
    ask: text('sm', theme.colors.magenta),
    note: {
      flexDirection: 'row',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(1),
      paddingTop: theme.spacing(2),
    },
    noteText: { ...text('sm', theme.colors.dim), flex: 1, lineHeight: theme.lineHeightRelaxed.sm },
  };
});
