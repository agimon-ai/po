/*
 * Design target for the phone's customizable Home: tabs the person asks for, filled by their assistant.
 * The large header collapses on scroll, the tab strip pins, and pages swipe with the indicator following.
 * There is no edit mode: widgets are arranged by the assistant. Runtime code never imports this file.
 */
import {
  AgentAvatar,
  Button,
  CalendarIcon,
  fontOf,
  GearIcon,
  HandIcon,
  HomeIcon,
  ListRow,
  MessageIcon,
  Progress,
  SparklesIcon,
  TargetIcon,
  TaskIcon,
  UsersIcon,
} from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { CollapsibleTabs } from '../components/CollapsibleTabs';
import { DashboardTiles, type NativeDashboardTile } from '../components/DashboardTiles';
import { TabBar } from '../components/TabBar';
import { type DesignScheme, PhoneFrame } from './designFrame';

const noop = () => {};

interface HomeTab {
  key: string;
  label: string;
  /** Things waiting on the person in this tab. */
  waiting?: number;
  tiles: readonly NativeDashboardTile[];
}

function CollapsibleHome({
  scheme,
  tabs,
  summary,
  initialPosition,
  initialScroll,
  width,
  height,
  topInset,
}: {
  scheme: DesignScheme;
  tabs: readonly HomeTab[];
  summary: string;
  /** 1 opens the second tab; 0.45 freezes a swipe partway for a still. */
  initialPosition?: number;
  initialScroll?: number;
  /** A device check passes its real window; stills keep the frame they were approved at. */
  width?: number;
  height?: number;
  topInset?: number;
}) {
  return (
    <PhoneFrame scheme={scheme} width={width} height={height}>
      <CollapsibleTabs
        topInset={topInset}
        initialPosition={initialPosition}
        initialScroll={initialScroll}
        header={
          <View style={styles.heading}>
            <Text accessibilityRole="header" style={styles.title}>
              Home
            </Text>
            <Text style={styles.summary} numberOfLines={2}>
              {summary}
            </Text>
          </View>
        }
        tabs={tabs.map(({ tiles, ...tab }) => ({
          ...tab,
          content: (
            <>
              {tiles.length > 0 ? (
                <DashboardTiles tiles={tiles} />
              ) : (
                <View style={styles.empty}>
                  <SparklesIcon size={24} color="dim" />
                  <Text style={styles.emptyTitle}>Nothing in {tab.label} yet</Text>
                  <Text style={styles.quiet}>Tell Po what you want to see here and it will fill this tab.</Text>
                </View>
              )}
              <Button variant={tiles.length > 0 ? 'ghost' : 'primary'} onPress={noop} style={styles.ask}>
                Ask Po to change this tab
              </Button>
            </>
          ),
        }))}
      />
      <TabBar
        items={[
          { key: 'home', label: 'Home', Icon: HomeIcon, badge: 2 },
          { key: 'sessions', label: 'Sessions', Icon: MessageIcon },
          { key: 'settings', label: 'Settings', Icon: GearIcon },
        ]}
        activeKey="home"
        onSelect={noop}
      />
    </PhoneFrame>
  );
}

function Rows({ rows }: { rows: readonly { title: string; detail: string; agent?: string; at?: string }[] }) {
  return (
    <View>
      {rows.map((row) => (
        <ListRow
          key={row.title}
          {...(row.agent === undefined ? {} : { leading: <AgentAvatar name={row.agent} size="sm" /> })}
          title={row.title}
          description={row.detail}
          trailing={row.at === undefined ? undefined : <Text style={styles.quiet}>{row.at}</Text>}
          onPress={noop}
        />
      ))}
    </View>
  );
}

/** A widget an assistant filled says who wrote it and when, so stale content is visible. */
function Filled({ by, at, children }: { by: string; at: string; children: ReactNode }) {
  return (
    <View style={styles.filled}>
      {children}
      <Text style={styles.quiet}>
        {by} updated this at {at}
      </Text>
    </View>
  );
}

function Figure({ children }: { children: ReactNode }) {
  return <Text style={styles.figure}>{children}</Text>;
}

function Reports({ children }: { children: ReactNode }) {
  return <View style={styles.reports}>{children}</View>;
}

const waiting: NativeDashboardTile = {
  key: 'waiting',
  title: 'Waiting for you',
  Icon: HandIcon,
  size: 'wide',
  body: (
    <Rows
      rows={[
        { title: 'ios', detail: 'Waiting for your input', agent: 'Ponytail', at: '6m' },
        { title: 'polo', detail: 'Waiting for your input', agent: 'Polo', at: '11m' },
      ]}
    />
  ),
};
const comingUp: NativeDashboardTile = {
  key: 'calendar',
  title: 'Coming up',
  Icon: CalendarIcon,
  size: 'wide',
  body: (
    <Rows
      rows={[
        { title: 'Review changes', detail: 'Today', at: '11:00' },
        { title: 'Ship release notes', detail: 'Thursday', at: '14:30' },
      ]}
    />
  ),
};
const todayTile: NativeDashboardTile = {
  key: 'today',
  title: 'Today',
  Icon: TaskIcon,
  size: 'wide',
  body: (
    <Rows
      rows={[
        { title: 'ui-update', detail: 'Ready when you are', agent: 'Ponytail', at: '09:58' },
        { title: 'desktop', detail: 'Running · 8m', agent: 'Ponytail', at: '09:51' },
        { title: 'Update release notes', detail: 'Finished', agent: 'Polo', at: '09:40' },
        { title: 'Preview deploy', detail: 'Failed: the test step exited with code 1', agent: 'Polo', at: '09:30' },
      ]}
    />
  ),
};
const launch: readonly NativeDashboardTile[] = [
  {
    key: 'readiness',
    title: 'Launch readiness',
    Icon: TargetIcon,
    size: 'wide',
    body: (
      <Filled by="Polo" at="09:55">
        <Figure>9 of 12 done</Figure>
        <Progress label="Launch readiness" value={9} max={12} />
      </Filled>
    ),
  },
  {
    key: 'left',
    title: 'Still to do',
    Icon: TaskIcon,
    size: 'wide',
    body: (
      <Filled by="Polo" at="09:55">
        <Rows
          rows={[
            { title: 'App Store screenshots', detail: 'Ponytail is on it', agent: 'Ponytail' },
            { title: 'Release notes', detail: 'Needs a final read', agent: 'Polo' },
            { title: 'Support replies', detail: 'Not started' },
          ]}
        />
      </Filled>
    ),
  },
];
const team: readonly NativeDashboardTile[] = [
  {
    key: 'org',
    title: 'Org chart',
    Icon: UsersIcon,
    size: 'wide',
    onOpen: noop,
    body: (
      <View>
        <ListRow leading={<AgentAvatar name="Polo" coordinator size="sm" />} title="Polo" description="Coordinator" />
        <Reports>
          <ListRow leading={<AgentAvatar name="Ponytail" size="sm" />} title="Ponytail" description="Product and UI" />
          <ListRow leading={<AgentAvatar name="Juniper" size="sm" />} title="Juniper" description="Release and QA" />
        </Reports>
      </View>
    ),
  },
];

const home: HomeTab = { key: 'home', label: 'Today', waiting: 2, tiles: [waiting, comingUp, todayTile] };
const defaults: readonly HomeTab[] = [home];
const custom: readonly HomeTab[] = [
  home,
  { key: 'launch', label: 'Launch', tiles: launch },
  { key: 'team', label: 'Team', tiles: team },
  { key: 'reading', label: 'Reading', tiles: [] },
];
const SUMMARY = 'Po finished 3 things today. 2 things would like your eye, whenever you are ready.';

export const meta = {
  title: 'Native/Design/HomeTabs',
  component: CollapsibleHome,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;

export const Playground = {
  render: (device?: { width?: number; height?: number; topInset?: number }) => (
    <CollapsibleHome scheme="dark" tabs={custom} summary={SUMMARY} {...device} />
  ),
};
export const Light = { render: () => <CollapsibleHome scheme="light" tabs={custom} summary={SUMMARY} /> };
export const Default = { render: () => <CollapsibleHome scheme="light" tabs={defaults} summary={SUMMARY} /> };
export const Collapsed = {
  render: () => <CollapsibleHome scheme="light" tabs={custom} summary={SUMMARY} initialScroll={180} />,
};
export const CollapsedDark = {
  render: () => <CollapsibleHome scheme="dark" tabs={custom} summary={SUMMARY} initialScroll={180} />,
};
export const MidSwipe = {
  render: () => <CollapsibleHome scheme="dark" tabs={custom} summary={SUMMARY} initialPosition={0.45} />,
};
export const Launch = {
  render: () => <CollapsibleHome scheme="light" tabs={custom} summary={SUMMARY} initialPosition={1} />,
};
export const TeamDark = {
  render: () => <CollapsibleHome scheme="dark" tabs={custom} summary={SUMMARY} initialPosition={2} />,
};
export const EmptyTab = {
  render: () => <CollapsibleHome scheme="light" tabs={custom} summary={SUMMARY} initialPosition={3} />,
};

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  return {
    heading: {
      height: 112,
      justifyContent: 'flex-end',
      paddingHorizontal: theme.spacing(4),
      paddingBottom: theme.spacing(1),
      gap: theme.spacing(1),
    },
    title: {
      fontFamily: sans,
      fontSize: theme.fontSize['2xl'],
      lineHeight: theme.lineHeight['2xl'],
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    summary: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeightRelaxed.sm,
      color: theme.colors.dim,
    },
    filled: { gap: theme.spacing(2) },
    figure: {
      fontFamily: sans,
      fontSize: theme.fontSize.xl,
      lineHeight: theme.lineHeight.xl,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    quiet: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeightRelaxed.sm,
      color: theme.colors.dim,
    },
    reports: { paddingLeft: theme.spacing(6) },
    empty: { alignItems: 'center', gap: theme.spacing(2), paddingVertical: theme.spacing(10) },
    emptyTitle: {
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    ask: { alignSelf: 'center' },
  };
});
