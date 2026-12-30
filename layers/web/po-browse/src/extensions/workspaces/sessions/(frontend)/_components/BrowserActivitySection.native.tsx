import { t } from '@agimon-ai/po-core/native';
import { useT } from '@agimon-ai/po-core/native';
import {
  AlertIcon,
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  CloseIcon,
  Dot,
  type DotTone,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  fontOf,
  KebabIcon,
  LoadingState,
  LiveDuration,
  ListRow,
  PlayIcon,
} from '@agimon-ai/po-native-components';
import { useCallback, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  browserSummary,
  tabCount,
  type BrowserIdentityState,
  type BrowserIdentityView,
  type BrowserTabView,
} from '../_lib/browseModel';
import { hostOf, identityClock } from '../_lib/browseView';

export interface BrowserActivitySectionProps {
  identities: BrowserIdentityView[];
  /** True until the hub first lists this session's browsers. */
  loading?: boolean;
  onOpenTab?: (identityId: string, tabId: string) => void;
  onCloseTab?: (identityId: string, tabId: string) => void;
  /** Closes a browser's tabs and drops it from the dock until Po uses it again. */
  onCloseBrowser?: (identityId: string) => void;
  onCloseAsleep?: (identityIds: string[]) => void;
  /** Reopens an asleep browser with its last tabs. */
  onWakeBrowser?: (identityId: string) => void;
  /** Hides a crashed browser until Po uses it again. */
  onDismissBrowser?: (identityId: string) => void;
  /** Identity id to the wake or close still running, in plain words. */
  busy?: Readonly<Record<string, string>>;
  /** True while the list is not updating; it shows the last one Po had. */
  stale?: boolean;
  /** A close that failed, in plain words. */
  error?: string;
}

const STATE_DOT: Readonly<Record<BrowserIdentityState, DotTone>> = {
  active: 'green',
  idle: 'neutral',
  asleep: 'muted',
  crashed: 'red',
};

/**
 * The browser group's body in the native Activity sheet, mirroring the cockpit
 * dock: one row per browser, working ones open to their tabs. A phone has no
 * hover, so close buttons stay visible and a browser's menu rises as a sheet.
 */
export function BrowserActivitySection({
  identities,
  loading = false,
  onOpenTab,
  onCloseTab,
  onCloseBrowser,
  onCloseAsleep,
  onWakeBrowser,
  onDismissBrowser,
  busy,
  stale = false,
  error,
}: BrowserActivitySectionProps) {
  const t = useT();
  if (identities.length === 0 && loading && !stale && !error) {
    return (
      <LoadingState
        testID="activity-loading-browser"
        size="inline"
        label={t('browse.ui.loadingBrowsers', 'Loading browsers')}
      />
    );
  }
  if (identities.length === 0 && !stale && !error) {
    return (
      <EmptyState
        testID="activity-summary-browser"
        size="inline"
        title={t('browse.ui.noBrowserYet', 'No browser yet')}
        description={t('browse.ui.poOpensOneWhenATaskNeedsTheWeb', 'Po opens one when a task needs the web.')}
      />
    );
  }
  const sleeping = identities.filter((identity) => identity.state === 'asleep');
  return (
    <View testID="activity-browser-identities" style={styles.section}>
      {identities.length > 0 ? (
        <Text testID="activity-summary-browser" style={styles.dim}>
          {browserSummary(t, identities)}
        </Text>
      ) : null}
      {stale ? (
        <View testID="activity-browser-stale" style={styles.notice}>
          <Dot tone="muted" />
          <Text style={styles.dim}>{t('browse.ui.notUpdating', 'Not updating. Po keeps trying.')}</Text>
        </View>
      ) : null}
      {error ? (
        <View accessibilityRole="alert" style={styles.notice}>
          <AlertIcon size={14} color="red" />
          <Text style={styles.error}>{error}</Text>
        </View>
      ) : null}
      {identities.map((identity) => (
        <IdentityRow
          key={identity.id}
          identity={identity}
          onOpenTab={onOpenTab}
          onCloseTab={onCloseTab}
          onCloseBrowser={onCloseBrowser}
          onWakeBrowser={onWakeBrowser}
          onDismissBrowser={onDismissBrowser}
          busy={busy?.[identity.id]}
        />
      ))}
      {sleeping.length > 1 && onCloseAsleep ? (
        <Button
          variant="ghost"
          size="sm"
          style={styles.closeAsleep}
          disabled={sleeping.some((identity) => busy?.[identity.id] !== undefined)}
          onPress={() => onCloseAsleep(sleeping.map((identity) => identity.id))}
        >
          {t('browse.actions.closeAsleep', 'Close {count} asleep browsers', { count: sleeping.length })}
        </Button>
      ) : null}
    </View>
  );
}

interface IdentityRowProps {
  identity: BrowserIdentityView;
  onOpenTab?: (identityId: string, tabId: string) => void;
  onCloseTab?: (identityId: string, tabId: string) => void;
  onCloseBrowser?: (identityId: string) => void;
  onWakeBrowser?: (identityId: string) => void;
  onDismissBrowser?: (identityId: string) => void;
  busy?: string;
}

function IdentityRow({
  identity,
  onOpenTab,
  onCloseTab,
  onCloseBrowser,
  onWakeBrowser,
  onDismissBrowser,
  busy,
}: IdentityRowProps) {
  const t = useT();
  const { state, tabs } = identity;
  const [open, setOpen] = useState(state === 'active');
  const asleep = state === 'asleep';
  return (
    <View testID={`activity-browser-${identity.id}`} style={styles.identity}>
      <View style={styles.line}>
        <Pressable
          style={({ pressed }) => [styles.grow, pressed && styles.pressed]}
          disabled={tabs.length === 0}
          accessibilityRole="button"
          accessibilityLabel={`${identity.name}, ${busy ?? identityClock(t, identity, Date.now()).text}`}
          accessibilityState={tabs.length > 0 ? { expanded: open } : undefined}
          onPress={() => setOpen(!open)}
        >
          <View style={styles.nameLine}>
            <Dot tone={STATE_DOT[state]} pulse={state === 'active'} />
            <Text numberOfLines={1} style={styles.name}>
              {identity.name}
            </Text>
            {tabs.length > 0 && !open ? <Text style={styles.dim}>{tabCount(t, tabs.length)}</Text> : null}
            {tabs.length > 0 ? (
              open ? (
                <ChevronDownIcon size={14} />
              ) : (
                <ChevronRightIcon size={14} color="faint" />
              )
            ) : null}
          </View>
          {busy ? <Text style={styles.status}>{busy}</Text> : <IdentityStatus identity={identity} />}
        </Pressable>
        {asleep && onWakeBrowser ? (
          <Button
            variant="ghost"
            size="sm"
            style={styles.action}
            disabled={busy !== undefined}
            onPress={() => onWakeBrowser(identity.id)}
          >
            <PlayIcon size={14} />
            {t('browse.ui.wake', 'Wake')}
          </Button>
        ) : null}
        {/* A crashed browser has nothing left to close; Po reopens it on its own, so it can only be dismissed. */}
        {state === 'crashed' && onDismissBrowser ? (
          <Button variant="ghost" size="sm" style={styles.action} onPress={() => onDismissBrowser(identity.id)}>
            {t('browse.ui.dismiss', 'Dismiss')}
          </Button>
        ) : null}
        {state !== 'crashed' && onCloseBrowser ? (
          <DropdownMenu>
            <DropdownMenuTrigger
              variant="ghost"
              size="icon"
              style={styles.icon}
              accessibilityLabel={t('browse.actions.manage', 'Manage {name}', { name: identity.name })}
            >
              <KebabIcon size={16} />
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              <DropdownMenuItem disabled={busy !== undefined} onSelect={() => onCloseBrowser(identity.id)}>
                {t('browse.ui.closeBrowser', 'Close browser')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </View>
      {open && tabs.length > 0 ? (
        <View
          accessibilityLabel={t('browse.tabs.inIdentity', 'Tabs in {name}', { name: identity.name })}
          style={styles.tabs}
        >
          {tabs.map((tab) =>
            asleep ? (
              <View key={tab.id} style={styles.tab}>
                <View style={styles.tabPress}>
                  <TabLabel tab={tab} here={false} />
                </View>
                {onWakeBrowser ? (
                  <Button
                    variant="ghost"
                    size="sm"
                    style={styles.action}
                    disabled={busy !== undefined}
                    accessibilityLabel={t('browse.tabs.wakeTabTitle', 'Wake tab {title}', { title: tab.title })}
                    onPress={() => onWakeBrowser(identity.id)}
                  >
                    {t('browse.ui.wake', 'Wake')}
                  </Button>
                ) : null}
              </View>
            ) : (
              <View key={tab.id} style={styles.tab}>
                <View testID={`activity-browser-tab-${tab.id}`} style={styles.tabPress}>
                  <ListRow
                    title={<TabLabel tab={tab} here={tab.current && state === 'active'} />}
                    selected={tab.current}
                    accessibilityLabel={t('browse.tabs.watchLive', 'Watch {title} live', { title: tab.title })}
                    onPress={onOpenTab ? () => onOpenTab(identity.id, tab.id) : undefined}
                    disclosure={onOpenTab !== undefined}
                  />
                </View>
                {onCloseTab ? (
                  <Button
                    variant="ghost"
                    size="icon"
                    style={styles.icon}
                    disabled={busy !== undefined}
                    accessibilityLabel={t('browse.tabs.closeTabTitle', 'Close tab {title}', { title: tab.title })}
                    onPress={() => onCloseTab(identity.id, tab.id)}
                  >
                    <CloseIcon size={14} />
                  </Button>
                ) : null}
              </View>
            ),
          )}
        </View>
      ) : null}
    </View>
  );
}

function TabLabel({ tab, here }: { tab: BrowserTabView; here: boolean }) {
  return (
    <View style={styles.line}>
      <View style={[styles.initial, here && styles.initialHere]}>
        <Text style={[styles.initialText, here && styles.initialTextHere]}>{tab.title.charAt(0).toUpperCase()}</Text>
      </View>
      <View style={styles.grow}>
        <Text numberOfLines={1} style={tab.current ? styles.tabTitleCurrent : styles.tabTitle}>
          {tab.title}
        </Text>
        <Text numberOfLines={1} style={styles.dim}>
          {here ? t('browse.tabs.poHere', 'Po is here · {host}', { host: hostOf(tab.url) }) : hostOf(tab.url)}
        </Text>
      </View>
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  section: { gap: theme.spacing(1) },
  identity: {
    paddingVertical: theme.spacing(1),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderColor: theme.colors['border-soft'],
  },
  line: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1) },
  grow: { flex: 1, minWidth: 0, minHeight: 44, justifyContent: 'center', gap: theme.spacing(0.5) },
  nameLine: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  name: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  status: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
    paddingLeft: theme.spacing(4),
  },
  notice: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1.5) },
  action: { minHeight: 44 },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  error: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.text,
  },
  icon: { width: 44, height: 44, padding: 0 },
  tabs: { paddingLeft: theme.spacing(4), paddingBottom: theme.spacing(1) },
  tab: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1), minHeight: 44 },
  tabPress: { flex: 1, minWidth: 0 },
  pressed: { backgroundColor: theme.colors.deep },
  initial: {
    width: 20,
    height: 20,
    borderRadius: theme.borderRadius.sm,
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.deep,
  },
  initialHere: { backgroundColor: theme.colors['tint-green'] },
  initialText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize['2xs'],
    fontWeight: '600',
    color: theme.colors.dim,
  },
  initialTextHere: { color: theme.colors.green },
  tabTitle: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  tabTitleCurrent: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  closeAsleep: { alignSelf: 'flex-start', minHeight: 44 },
}));

function IdentityStatus({ identity }: { identity: BrowserIdentityView }) {
  const t = useT();
  const clock = useCallback((now: number) => identityClock(t, identity, now), [identity, t]);
  if (identity.lastUsedAt !== undefined && (identity.state === 'idle' || identity.state === 'asleep'))
    return <LiveDuration clock={clock} style={styles.status} />;
  return (
    <Text numberOfLines={identity.state === 'crashed' ? undefined : 1} style={styles.status}>
      {clock(Date.now()).text}
    </Text>
  );
}
