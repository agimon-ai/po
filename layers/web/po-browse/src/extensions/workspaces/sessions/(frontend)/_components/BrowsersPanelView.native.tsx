import { useT } from '@agimon-ai/po-core/native';
import {
  Button,
  Dot,
  type DotTone,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
  EmptyState,
  fontOf,
  GearIcon,
  GlobeIcon,
  KebabIcon,
  LoadingState,
  Panel,
} from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import {
  browserSummary,
  identityLine,
  type BrowserIdentityState,
  type BrowserIdentityView,
  type BrowserTabView,
} from '../_lib/browseModel';
import { hostOf } from '../_lib/browseView';

export interface BrowsersPanelViewProps {
  identities: BrowserIdentityView[];
  /** True until the hub first lists this session's browsers. */
  loading?: boolean;
  /** The tab's latest frame; undefined draws the placeholder. */
  renderFrame?: (identity: BrowserIdentityView, tab: BrowserTabView) => ReactNode;
  /** Identity id to the in-flight action, in plain words, e.g. "Waking up". */
  busy?: Readonly<Record<string, string>>;
  /** False where the host cannot show a window, such as a container workspace. */
  canShowWindow?: boolean;
  /** An action that failed, in plain words. */
  error?: string;
  /** Tab id to a short note under its title, such as "Saving snapshot". */
  tabNotice?: Readonly<Record<string, string>>;
  /** Opens Browser settings; absent in hosts without settings. */
  onOpenSettings?: () => void;
  onWatch?: (identityId: string, tabId: string) => void;
  onSnapshot?: (identityId: string, tabId: string) => void;
  onCopyUrl?: (url: string) => void;
  onCloseTab?: (identityId: string, tabId: string) => void;
  onWake?: (identityId: string) => void;
  onSleep?: (identityId: string) => void;
  onToggleWindow?: (identityId: string, window: 'headed' | 'headless') => void;
  onCloseBrowser?: (identityId: string) => void;
  /** Stories only: the menu drawn open, `identity:<id>` or `tab:<id>`. */
  openMenu?: string;
}

const STATE_DOT: Readonly<Record<BrowserIdentityState, DotTone>> = {
  active: 'green',
  idle: 'neutral',
  asleep: 'muted',
  crashed: 'red',
};

/**
 * The Browser tab on the phone, mirroring the cockpit: one section per browser, a
 * full-width card per tab, and each menu rising as a sheet. No hover, so every menu
 * button stays visible.
 */
export function BrowsersPanelView(props: BrowsersPanelViewProps) {
  const t = useT();
  const { identities, error, loading = false, onOpenSettings } = props;
  const settingsLabel = t('browse.ui.browserSettings', 'Browser settings');
  if (identities.length === 0 && loading) {
    return <LoadingState testID="browsers-loading" label={t('browse.ui.loadingBrowsers', 'Loading browsers')} />;
  }
  if (identities.length === 0) {
    return (
      <EmptyState
        title={t('browse.ui.noBrowserYet', 'No browser yet')}
        description={t('browse.ui.poOpensOneWhenATaskNeedsTheWeb', 'Po opens one when a task needs the web.')}
        {...(onOpenSettings ? { secondaryAction: { label: settingsLabel, onAction: onOpenSettings } } : {})}
      />
    );
  }
  return (
    <ScrollView testID="browsers-panel" contentContainerStyle={styles.content}>
      <View style={styles.header}>
        <Text style={[styles.dim, styles.grow]}>{browserSummary(t, identities)}</Text>
        {onOpenSettings ? (
          <Button variant="ghost" size="sm" onPress={onOpenSettings} accessibilityLabel={settingsLabel}>
            <GearIcon size={16} />
          </Button>
        ) : null}
      </View>
      {error ? (
        <Text accessibilityRole="alert" style={styles.error}>
          {error}
        </Text>
      ) : null}
      {identities.map((identity) => (
        <IdentitySection key={identity.id} {...props} identity={identity} />
      ))}
    </ScrollView>
  );
}

function IdentitySection(props: BrowsersPanelViewProps & { identity: BrowserIdentityView }) {
  const t = useT();
  const { identity, busy, canShowWindow = true, openMenu } = props;
  const { state, tabs } = identity;
  const pending = busy?.[identity.id];
  const live = state === 'active' || state === 'idle';
  // A temporary browser has no profile to keep, so it can only be closed.
  const manageable = identity.profile !== false;
  return (
    <View testID={`browsers-identity-${identity.id}`} accessibilityLabel={identity.name} style={styles.section}>
      <View style={styles.header}>
        <View style={styles.grow}>
          <View style={styles.nameLine}>
            <Dot tone={STATE_DOT[state]} pulse={state === 'active' || pending !== undefined} />
            <Text accessibilityRole="header" numberOfLines={1} style={styles.name}>
              {identity.name}
            </Text>
          </View>
          <Text numberOfLines={2} style={state === 'crashed' ? styles.crashed : styles.status}>
            {pending ?? identityLine(t, identity)}
            {live
              ? ` · ${identity.window === 'headed' ? t('browse.ui.windowShown', 'Window shown') : t('browse.ui.noWindow', 'No window')}`
              : ''}
          </Text>
        </View>
        {state !== 'crashed' && pending === undefined ? (
          <DropdownMenu defaultOpen={openMenu === `identity:${identity.id}`}>
            <DropdownMenuTrigger
              variant="ghost"
              size="icon"
              style={styles.icon}
              accessibilityLabel={t('browse.actions.manage', 'Manage {name}', { name: identity.name })}
            >
              <KebabIcon size={16} />
            </DropdownMenuTrigger>
            <DropdownMenuContent>
              {manageable && state === 'asleep' ? (
                <DropdownMenuItem onSelect={() => props.onWake?.(identity.id)}>
                  {t('browse.ui.wakeUp', 'Wake up')}
                </DropdownMenuItem>
              ) : null}
              {manageable && live && canShowWindow ? (
                <DropdownMenuItem
                  onSelect={() =>
                    props.onToggleWindow?.(identity.id, identity.window === 'headed' ? 'headless' : 'headed')
                  }
                >
                  {identity.window === 'headed'
                    ? t('browse.ui.hideWindow', 'Hide window')
                    : t('browse.ui.showWindow', 'Show window')}
                </DropdownMenuItem>
              ) : null}
              {manageable && live ? (
                <DropdownMenuItem onSelect={() => props.onSleep?.(identity.id)}>
                  {t('browse.ui.putToSleep', 'Put to sleep')}
                </DropdownMenuItem>
              ) : null}
              {manageable ? <DropdownMenuSeparator /> : null}
              <DropdownMenuItem onSelect={() => props.onCloseBrowser?.(identity.id)}>
                {t('browse.ui.closeBrowser', 'Close browser')}
              </DropdownMenuItem>
            </DropdownMenuContent>
          </DropdownMenu>
        ) : null}
      </View>
      {tabs.map((tab) => (
        <TabCard key={tab.id} {...props} tab={tab} />
      ))}
    </View>
  );
}

/** The card's frame area before the first frame arrives, or while the browser stops answering. */
export function FramePlaceholder({ unavailable = false }: { unavailable?: boolean }) {
  const t = useT();
  return (
    <View style={styles.placeholder}>
      <GlobeIcon size={20} color="faint" />
      <Text style={styles.dim}>
        {unavailable
          ? t('browse.ui.previewUnavailable', 'Preview unavailable')
          : t('browse.ui.waitingForTheFirstFrame', 'Waiting for the first frame')}
      </Text>
    </View>
  );
}

function TabCard(props: BrowsersPanelViewProps & { identity: BrowserIdentityView; tab: BrowserTabView }) {
  const t = useT();
  const { identity, tab, renderFrame, openMenu } = props;
  const notice = props.tabNotice?.[tab.id];
  const asleep = identity.state === 'asleep';
  const here = identity.state === 'active' && tab.current;
  const watch = () => props.onWatch?.(identity.id, tab.id);
  const frame = renderFrame?.(identity, tab);
  return (
    <Panel testID={`browsers-tab-${tab.id}`}>
      {/* An asleep browser has no frames; its card is the title row alone. */}
      {asleep ? null : (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('browse.tabs.watchLive', 'Watch {title} live', { title: tab.title })}
          onPress={watch}
          style={styles.frame}
        >
          {/* Absolute, so a tall frame is cropped to the card's 16:9 rather than stretching it. */}
          <View style={styles.fill}>{frame ?? <FramePlaceholder />}</View>
          {here ? (
            <View style={styles.here}>
              <Text style={styles.hereText}>{t('browse.ui.poIsHere', 'Po is here')}</Text>
            </View>
          ) : null}
        </Pressable>
      )}
      <View style={[styles.titleRow, !asleep && styles.titleRule]}>
        <View style={styles.grow}>
          <Text numberOfLines={1} style={tab.current ? styles.titleCurrent : styles.title}>
            {tab.title}
          </Text>
          {notice ? (
            <Text numberOfLines={1} accessibilityLiveRegion="polite" style={styles.notice}>
              {notice}
            </Text>
          ) : (
            <Text numberOfLines={1} style={styles.dim}>
              {hostOf(tab.url)}
            </Text>
          )}
        </View>
        <DropdownMenu defaultOpen={openMenu === `tab:${tab.id}`}>
          <DropdownMenuTrigger
            variant="ghost"
            size="icon"
            style={styles.icon}
            accessibilityLabel={t('browse.actions.manage', 'Manage {name}', { name: tab.title })}
          >
            <KebabIcon size={16} />
          </DropdownMenuTrigger>
          <DropdownMenuContent>
            {/* The card itself opens the live view, so the menu does not repeat it. */}
            {!asleep && props.onSnapshot ? (
              <DropdownMenuItem onSelect={() => props.onSnapshot?.(identity.id, tab.id)}>
                {t('browse.ui.snapshotToAuthor', 'Snapshot to Author')}
              </DropdownMenuItem>
            ) : null}
            <DropdownMenuItem onSelect={() => props.onCopyUrl?.(tab.url)}>
              {t('browse.ui.copyURL', 'Copy URL')}
            </DropdownMenuItem>
            {asleep ? null : <DropdownMenuSeparator />}
            {asleep ? null : (
              <DropdownMenuItem onSelect={() => props.onCloseTab?.(identity.id, tab.id)}>
                {t('browse.ui.closeTab', 'Close tab')}
              </DropdownMenuItem>
            )}
          </DropdownMenuContent>
        </DropdownMenu>
      </View>
    </Panel>
  );
}

const styles = StyleSheet.create((theme) => ({
  content: { padding: theme.spacing(4), gap: theme.spacing(5) },
  section: { gap: theme.spacing(2) },
  header: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1) },
  grow: { flex: 1, minWidth: 0, gap: theme.spacing(0.5) },
  nameLine: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  name: {
    flexShrink: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  status: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  crashed: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.red,
  },
  dim: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  notice: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.green,
  },
  error: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.red,
  },
  icon: { width: 44, height: 44, padding: 0 },
  frame: { aspectRatio: 16 / 9, overflow: 'hidden', backgroundColor: theme.colors.deep },
  fill: { position: 'absolute', top: 0, right: 0, bottom: 0, left: 0 },
  placeholder: { flex: 1, alignItems: 'center', justifyContent: 'center', gap: theme.spacing(1) },
  here: {
    position: 'absolute',
    top: theme.spacing(2),
    left: theme.spacing(2),
    paddingHorizontal: theme.spacing(1.5),
    paddingVertical: theme.spacing(0.5),
    borderRadius: theme.borderRadius.sm,
    backgroundColor: theme.colors['tint-green'],
  },
  hereText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    fontWeight: '600',
    color: theme.colors.green,
  },
  titleRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(1), paddingLeft: theme.spacing(3) },
  titleRule: { borderTopWidth: StyleSheet.hairlineWidth, borderColor: theme.colors['border-soft'] },
  title: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    color: theme.colors.text,
  },
  titleCurrent: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: '600',
    color: theme.colors.hi,
  },
}));
