import { fontOf, PoNativeProvider } from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet, UnistylesRuntime } from 'react-native-unistyles';

import type {} from '../../../../../types/unistyles.native';
import type { BrowserIdentityView } from '../_lib/browseModel';
import { ACTIVE_IDENTITY, ASLEEP_IDENTITY, CRASHED_IDENTITY, IDLE_IDENTITY } from './browser.fixture';
import { BrowserActivitySection } from './BrowserActivitySection.native';
import { BrowserLiveView } from './BrowserLiveView.native';
import { BrowsersPanelView } from './BrowsersPanelView.native';

const noop = () => undefined;
const HANDLERS = { onOpenTab: noop, onCloseTab: noop, onCloseBrowser: noop, onCloseAsleep: noop };

const asleep = (id: string, lastUsed: string, title: string): BrowserIdentityView => ({
  id,
  name: id,
  state: 'asleep',
  window: 'headless',
  lastUsed,
  tabs: [{ id: `${id}.1`, title, url: `http://127.0.0.1:4173/${id}`, current: true }],
});

const CURRENT_TAB = ACTIVE_IDENTITY.tabs[0]!;
const OTHER_TAB = ACTIVE_IDENTITY.tabs[1]!;

function ActivityFrame({ children }: { children: ReactNode }) {
  return (
    <View style={styles.content}>
      <Text style={styles.heading}>Browser</Text>
      {children}
    </View>
  );
}
/** A drawn checkout page standing in for a frame, so the render never depends on a real browser. */
function FakePage() {
  return (
    <View style={styles.page}>
      <Text style={styles.pageTitle}>Delivery details</Text>
      {['Full name', 'Street address', 'Postcode'].map((label) => (
        <View key={label} style={styles.field}>
          <Text style={styles.dim}>{label}</Text>
        </View>
      ))}
      <View style={styles.pageButton} />
    </View>
  );
}

/** The renderer's viewport is one phone, so each export is one full screen in one scheme. */
function Screen({ scheme, children }: { scheme: 'light' | 'dark'; children: ReactNode }) {
  UnistylesRuntime.setAdaptiveThemes(false);
  UnistylesRuntime.setTheme(scheme);
  return (
    <PoNativeProvider>
      <View style={styles.phone}>{children}</View>
    </PoNativeProvider>
  );
}

const CASES = {
  /** Every state, the working browser open. */
  Activity: () => (
    <ActivityFrame>
      <BrowserActivitySection
        identities={[ACTIVE_IDENTITY, IDLE_IDENTITY, ASLEEP_IDENTITY, CRASHED_IDENTITY]}
        {...HANDLERS}
      />
    </ActivityFrame>
  ),
  /** Several asleep, a long name, and a close the daemon refused. */
  ActivityCrowded: () => (
    <ActivityFrame>
      <BrowserActivitySection
        identities={[
          { ...ACTIVE_IDENTITY, lastUsed: 'now' },
          asleep('browser-mutation', 'just now', 'Fixture two'),
          asleep('codemode-missing-target-with-a-long-name', '13 min ago', 'Fixture missing target'),
          asleep('codemode-scratch', '21 min ago', 'Scratch two'),
        ]}
        error="Po could not close this browser."
        {...HANDLERS}
      />
    </ActivityFrame>
  ),
  ActivityEmpty: () => (
    <ActivityFrame>
      <BrowserActivitySection identities={[]} {...HANDLERS} />
    </ActivityFrame>
  ),
  /** Po working on the tab shown. */
  Live: () => (
    <BrowserLiveView
      identity={ACTIVE_IDENTITY}
      tab={CURRENT_TAB}
      frame={<FakePage />}
      snapshot="idle"
      onSnapshot={noop}
    />
  ),
  /** Watching a tab Po left, and a snapshot that failed. */
  LiveStale: () => (
    <BrowserLiveView
      identity={ACTIVE_IDENTITY}
      tab={OTHER_TAB}
      frame={<FakePage />}
      stale="Po is on another tab"
      snapshot={{ error: 'This tab has closed.' }}
      onSnapshot={noop}
    />
  ),
  /** The person took control: Back / Forward / Reload, taps and swipes on the frame, a typing field below. */
  LiveInteractive: () => (
    <BrowserLiveView
      identity={ACTIVE_IDENTITY}
      tab={CURRENT_TAB}
      frame={<FakePage />}
      snapshot="idle"
      onSnapshot={noop}
      control
      onToggleControl={noop}
      onAction={noop}
    />
  ),
  /** A password or code is on screen, so control paused and the footer says why. */
  LiveSensitiveLocked: () => (
    <BrowserLiveView
      identity={ACTIVE_IDENTITY}
      tab={CURRENT_TAB}
      frame={<FakePage />}
      snapshot="idle"
      onToggleControl={noop}
      onAction={noop}
      controlNotice="Control paused because a password or code is on screen. It stays view only until the page moves on."
    />
  ),
  /** A page in the person's own browser refused input: control ended and the footer says why. */
  LiveViewOnlyExtension: () => (
    <BrowserLiveView
      identity={ACTIVE_IDENTITY}
      tab={CURRENT_TAB}
      frame={<FakePage />}
      snapshot="idle"
      onToggleControl={noop}
      onAction={noop}
      controlNotice="This page runs in your own browser, so it stays view only."
    />
  ),
  /** The tab closed; its last frame stays, muted. */
  LiveClosed: () => (
    <BrowserLiveView
      identity={IDLE_IDENTITY}
      tab={IDLE_IDENTITY.tabs[0]!}
      frame={<FakePage />}
      closed
      snapshot="idle"
    />
  ),
  /** No frame yet, insecure page, and no Author to snapshot into. */
  LiveWaiting: () => (
    <BrowserLiveView identity={IDLE_IDENTITY} tab={{ ...IDLE_IDENTITY.tabs[0]!, url: 'http://127.0.0.1:4173/' }} />
  ),
  /** The browser went to sleep while watched: the cause and the way back cover the last frame. */
  LiveAsleep: () => (
    <BrowserLiveView
      identity={ASLEEP_IDENTITY}
      tab={ASLEEP_IDENTITY.tabs[0] ?? CURRENT_TAB}
      frame={<FakePage />}
      closed
      notCurrent={{ cause: 'asleep' }}
      onWake={noop}
      onOpenBrowsers={noop}
    />
  ),
  LiveWaking: () => (
    <BrowserLiveView
      identity={ASLEEP_IDENTITY}
      tab={ASLEEP_IDENTITY.tabs[0] ?? CURRENT_TAB}
      closed
      notCurrent={{ cause: 'waking' }}
      onWake={noop}
      onOpenBrowsers={noop}
    />
  ),
  LiveWakeFailed: () => (
    <BrowserLiveView
      identity={CRASHED_IDENTITY}
      tab={CRASHED_IDENTITY.tabs[0] ?? CURRENT_TAB}
      closed
      notCurrent={{ cause: 'wake-failed', error: 'Po could not reopen this browser.' }}
      onWake={noop}
      onOpenBrowsers={noop}
    />
  ),
  /** The Browser tab: every state, a working browser's frames, one tab still waiting for its first frame. */
  Panel: () => (
    <BrowsersPanelView
      identities={[ACTIVE_IDENTITY, IDLE_IDENTITY, ASLEEP_IDENTITY, CRASHED_IDENTITY]}
      renderFrame={(identity) => (identity.id === IDLE_IDENTITY.id ? undefined : <FakePage />)}
      onSnapshot={noop}
    />
  ),
  PanelAsleep: () => <BrowsersPanelView identities={[ASLEEP_IDENTITY, CRASHED_IDENTITY]} />,
  PanelBrowserMenu: () => (
    <BrowsersPanelView
      identities={[ACTIVE_IDENTITY]}
      renderFrame={() => <FakePage />}
      openMenu={`identity:${ACTIVE_IDENTITY.id}`}
    />
  ),
  PanelTabMenu: () => (
    <BrowsersPanelView
      identities={[ACTIVE_IDENTITY]}
      renderFrame={() => <FakePage />}
      onSnapshot={noop}
      openMenu={`tab:${CURRENT_TAB.id}`}
    />
  ),
  /** Waking a browser, and a close the browser refused. */
  PanelPending: () => (
    <BrowsersPanelView
      identities={[ASLEEP_IDENTITY, ACTIVE_IDENTITY]}
      renderFrame={() => <FakePage />}
      busy={{ [ASLEEP_IDENTITY.id]: 'Waking up' }}
      error="Po could not close this tab."
    />
  ),
  PanelEmpty: () => <BrowsersPanelView identities={[]} />,
};

const story = (name: keyof typeof CASES, scheme: 'light' | 'dark' = 'dark') => ({
  render: () => <Screen scheme={scheme}>{CASES[name]()}</Screen>,
});

const meta = {
  title: 'Browser/Design/Browser (native)',
  component: BrowserActivitySection,
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = story('Activity');
export const Activity = story('Activity');
export const ActivityCrowded = story('ActivityCrowded');
export const ActivityEmpty = story('ActivityEmpty');
export const Live = story('Live');
export const LiveStale = story('LiveStale');
export const LiveClosed = story('LiveClosed');
export const LiveInteractive = story('LiveInteractive');
export const LiveSensitiveLocked = story('LiveSensitiveLocked');
export const LiveViewOnlyExtension = story('LiveViewOnlyExtension');
export const LiveWaiting = story('LiveWaiting');
export const LiveAsleep = story('LiveAsleep');
export const LiveWaking = story('LiveWaking');
export const LiveWakeFailed = story('LiveWakeFailed');
// The native renderer pins Appearance to dark, so light cases set Unistyles explicitly.
export const ActivityLight = story('Activity', 'light');
export const ActivityCrowdedLight = story('ActivityCrowded', 'light');
export const ActivityEmptyLight = story('ActivityEmpty', 'light');
export const LiveLight = story('Live', 'light');
export const LiveStaleLight = story('LiveStale', 'light');
export const LiveClosedLight = story('LiveClosed', 'light');
export const LiveWaitingLight = story('LiveWaiting', 'light');
export const Panel = story('Panel');
export const PanelAsleep = story('PanelAsleep');
export const PanelBrowserMenu = story('PanelBrowserMenu');
export const PanelTabMenu = story('PanelTabMenu');
export const PanelPending = story('PanelPending');
export const PanelEmpty = story('PanelEmpty');
export const PanelLight = story('Panel', 'light');
export const PanelBrowserMenuLight = story('PanelBrowserMenu', 'light');

const styles = StyleSheet.create((theme) => ({
  phone: { width: 393, height: 852, backgroundColor: theme.colors.bg, overflow: 'hidden' },
  content: { padding: theme.spacing(5), gap: theme.spacing(2) },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  page: { flex: 1, padding: theme.spacing(4), gap: theme.spacing(3), backgroundColor: theme.colors.panel },
  pageTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  field: {
    height: 40,
    justifyContent: 'center',
    paddingHorizontal: theme.spacing(3),
    borderWidth: 1,
    borderColor: theme.colors.border,
    borderRadius: theme.borderRadius.sm,
  },
  pageButton: { height: 40, width: 140, borderRadius: theme.borderRadius.sm, backgroundColor: theme.colors.deep },
}));
