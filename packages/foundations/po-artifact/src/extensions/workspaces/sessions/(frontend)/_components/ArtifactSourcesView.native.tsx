import { useT } from '@agimon-ai/po-core/native';
import {
  ActivityIcon,
  Button,
  ChevronDownIcon,
  Dot,
  EmptyState,
  FileIcon,
  fontOf,
  Input,
  KebabIcon,
  LoadingState,
  SectionLabel,
  Sheet,
  SheetBody,
  SheetContent,
  SheetHeader,
  SheetTitle,
  ageLabel,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import {
  createContext,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ComponentRef,
  type ComponentType,
  type ReactNode,
} from 'react';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type { ArtifactItem } from '../../../../../types/artifacts';
import type {
  ArtifactSourceActionProps,
  ArtifactSourceGroupProps,
  ArtifactSourceIcon,
  ArtifactSourcePanelProps,
  ArtifactSourceRowProps,
  ArtifactSourceTileProps,
} from '../../../../../types/artifactSource';
import {
  countTrackedSessionItems,
  isRecentArtifact,
  isTrackedSessionArtifact,
  resolveScrollAnchorIndex,
} from '../_lib/artifactSources';

export const RECENT_KEY = '__recent';
export const OTHER_KEY = '__other';
export const LINKED_KEY = '__linked';
const RECENT_LIMIT = 6;
const TOUCH_TARGET_MIN = 44;

export interface NativeArtifactSourceSection {
  key: string;
  label: string;
  icon: ArtifactSourceIcon;
  items: readonly ArtifactItem[];
  panel?: ComponentType<ArtifactSourcePanelProps>;
  action?: ComponentType<ArtifactSourceActionProps>;
  tracked?: false;
}

export interface NativeArtifactSourceHost {
  now: number;
  openPath?: string;
  isFresh(item: ArtifactItem): boolean;
  open(item: ArtifactItem): void;
  openInAuthor?: (path: string) => void;
  onSelectItem?: (item: ArtifactItem) => void;
  renderImage(item: ArtifactItem, compact: boolean): ReactNode;
  onItemLayout?: (path: string, y: number) => void;
}

const NativeSourceHostContext = createContext<NativeArtifactSourceHost | null>(null);

function useNativeSourceHost(): NativeArtifactSourceHost {
  const host = useContext(NativeSourceHostContext);
  if (host === null) throw new Error('Artifact source components must render inside ArtifactSourcesViewNative.');
  return host;
}

export function NativeArtifactSourceGroup({ title, meta, badge, children }: ArtifactSourceGroupProps) {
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

export function NativeArtifactSourceRow({ item, label, icon, strong, badge }: ArtifactSourceRowProps) {
  const host = useNativeSourceHost();
  const t = useT();
  const Icon = icon === undefined ? FileIcon : icon;
  const fresh = isTrackedSessionArtifact(item) && host.isFresh(item);
  const active = host.openPath === item.path;
  return (
    <View
      style={[styles.rowOuter, active ? styles.rowActive : null]}
      onLayout={(event) => host.onItemLayout?.(item.path, event.nativeEvent.layout.y)}
    >
      <Pressable
        accessibilityRole="button"
        accessibilityLabel={label}
        onPress={() => host.open(item)}
        style={styles.rowPress}
      >
        {Icon ? <Icon size={16} /> : null}
        <View style={styles.rowBody}>
          <Text numberOfLines={1} style={[styles.rowLabel, strong ? styles.rowStrong : null]}>
            {label}
          </Text>
          <Text numberOfLines={1} style={styles.rowMeta}>
            {ageLabel(item.modifiedAt, host.now)}
          </Text>
        </View>
        {badge ? <View style={styles.badgeWrap}>{badge}</View> : fresh ? <Dot tone="green" size="sm" /> : null}
      </Pressable>
      {host.onSelectItem && isTrackedSessionArtifact(item) ? (
        <Pressable
          accessibilityRole="button"
          accessibilityLabel={t('artifact.ui.itemActions', 'Actions for {name}', { name: label })}
          onPress={() => host.onSelectItem?.(item)}
          style={styles.rowAction}
        >
          <KebabIcon size={16} />
        </Pressable>
      ) : null}
    </View>
  );
}

export function NativeArtifactSourceTile({ item, label, caption }: ArtifactSourceTileProps) {
  const host = useNativeSourceHost();
  const fresh = isTrackedSessionArtifact(item) && host.isFresh(item);
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityLabel={`${label}, ${caption}`}
      onPress={() => host.open(item)}
      onLayout={(event) => host.onItemLayout?.(item.path, event.nativeEvent.layout.y)}
      style={styles.tile}
    >
      <View style={styles.tileImage}>
        {host.renderImage(item, false)}
        {fresh ? (
          <View style={styles.tileDot}>
            <Dot tone="green" size="sm" />
          </View>
        ) : null}
      </View>
      <Text numberOfLines={1} style={styles.tileLabel}>
        {label}
      </Text>
      <Text numberOfLines={1} style={styles.rowMeta}>
        {caption}
      </Text>
    </Pressable>
  );
}

function sectionFreshCount(section: NativeArtifactSourceSection, host: NativeArtifactSourceHost): number {
  return section.tracked === false
    ? 0
    : section.items.filter((item) => isTrackedSessionArtifact(item) && host.isFresh(item)).length;
}

function sectionTotalCount(section: NativeArtifactSourceSection): number {
  return section.tracked === false ? section.items.length : countTrackedSessionItems(section.items);
}

export interface ArtifactSourcesViewNativeProps {
  sessionId: string;
  sections: readonly NativeArtifactSourceSection[];
  openKey: string | null;
  onOpenKeyChange: (key: string | null) => void;
  query: string;
  onQueryChange: (query: string) => void;
  recentExpanded: boolean;
  onRecentExpandedChange: (expanded: boolean) => void;
  scrollAnchor?: string;
  onMarkAllViewed?: () => void;
  loading?: boolean;
  error?: string;
  onRetry?: () => void;
  header?: ReactNode;
  host: NativeArtifactSourceHost;
  renderCatchAll: (section: NativeArtifactSourceSection) => ReactNode;
  defaultMenuOpen?: boolean;
}

export function ArtifactSourcesViewNative(props: ArtifactSourcesViewNativeProps) {
  const t = useT();
  const [menuOpen, setMenuOpen] = useState(props.defaultMenuOpen ?? false);
  const openSection = props.openKey === null ? undefined : props.sections.find((s) => s.key === props.openKey);
  const activeKey = openSection?.key ?? RECENT_KEY;
  const scrollRef = useRef<ComponentRef<typeof ScrollView> | null>(null);
  const offsetsRef = useRef<Map<string, number>>(new Map());
  const restoredForRef = useRef<string | undefined>(undefined);

  const trackedRecent = useMemo(
    () =>
      props.sections
        .filter((section) => section.tracked !== false)
        .flatMap((section) => section.items.filter(isRecentArtifact).map((item) => ({ item, section })))
        .sort((a, b) => b.item.modifiedAt - a.item.modifiedAt),
    [props.sections],
  );
  const visibleRecent = props.recentExpanded ? trackedRecent : trackedRecent.slice(0, RECENT_LIMIT);

  const activeRowKeys = useMemo(() => {
    if (openSection === undefined) return visibleRecent.map((entry) => entry.item.path);
    return openSection.items.map((item) => item.path);
  }, [openSection, visibleRecent]);

  const restoreKey = `${props.sessionId}:${activeKey}:${props.scrollAnchor ?? ''}`;
  useEffect(() => {
    if (props.loading || restoredForRef.current === restoreKey) return;
    const index = resolveScrollAnchorIndex(activeRowKeys, props.scrollAnchor);
    const targetPath = activeRowKeys[index];
    const targetY = targetPath !== undefined && index > 0 ? offsetsRef.current.get(targetPath) : 0;
    if (targetY === undefined) return;
    scrollRef.current?.scrollTo?.({ y: targetY, animated: false });
    restoredForRef.current = restoreKey;
  }, [activeRowKeys, props.loading, props.scrollAnchor, restoreKey]);

  const elsewhereFresh =
    openSection !== undefined &&
    props.sections.some((section) => section !== openSection && sectionFreshCount(section, props.host) > 0);
  const activeFresh =
    openSection === undefined
      ? props.sections.reduce((sum, section) => sum + sectionFreshCount(section, props.host), 0)
      : sectionFreshCount(openSection, props.host);
  const activeTotal = openSection === undefined ? trackedRecent.length : sectionTotalCount(openSection);

  const OpenIcon = openSection?.icon ?? ActivityIcon;
  const ActiveAction = openSection?.action;
  const ActivePanel = openSection?.panel;

  const hostWithLayout: NativeArtifactSourceHost = useMemo(
    () => ({
      ...props.host,
      onItemLayout: (path, y) => {
        offsetsRef.current.set(path, y);
        if (props.scrollAnchor === path && restoredForRef.current !== restoreKey) {
          scrollRef.current?.scrollTo?.({ y, animated: false });
          restoredForRef.current = restoreKey;
        }
      },
    }),
    [props.host, props.scrollAnchor, restoreKey],
  );

  const countLabel = (total: number, fresh: number) =>
    fresh > 0 ? t('artifact.ui.newOfTotal', '{fresh} new of {total}', { fresh, total }) : String(total);

  return (
    <NativeSourceHostContext.Provider value={hostWithLayout}>
      <View style={styles.root}>
        {props.header}
        <View style={styles.toolbar}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={t('artifact.ui.switchSource', '{source}, switch artifact source{notice}', {
              source: openSection?.label ?? t('artifact.ui.recent', 'Recent'),
              notice: elsewhereFresh ? t('artifact.ui.otherNew', ', new files in other sources') : '',
            })}
            onPress={() => setMenuOpen(true)}
            style={styles.trigger}
          >
            <OpenIcon size={16} />
            <Text numberOfLines={1} style={styles.triggerLabel}>
              {openSection?.label ?? t('artifact.ui.recent', 'Recent')}
            </Text>
            <Text style={[styles.triggerCount, activeFresh > 0 ? styles.freshText : null]}>
              {countLabel(activeTotal, activeFresh)}
            </Text>
            <ChevronDownIcon size={16} />
            {elsewhereFresh ? <Dot tone="green" size="sm" /> : null}
          </Pressable>
          {ActiveAction ? <ActiveAction sessionId={props.sessionId} openInAuthor={props.host.openInAuthor} /> : null}
        </View>

        {openSection && !ActivePanel ? (
          <View style={styles.catchAll}>{props.renderCatchAll(openSection)}</View>
        ) : (
          <>
            <View style={styles.searchRow}>
              <Input
                value={props.query}
                onChangeText={props.onQueryChange}
                placeholder={t('artifact.ui.searchArtifacts', 'Search artifacts')}
                accessibilityLabel={t('artifact.ui.searchArtifacts', 'Search artifacts')}
                style={styles.searchInput}
              />
              {props.onMarkAllViewed ? (
                <Button variant="ghost" onPress={props.onMarkAllViewed} style={styles.minTouch}>
                  {t('artifact.ui.markAllViewed', 'Mark all viewed')}
                </Button>
              ) : null}
            </View>

            {props.loading ? (
              <LoadingState label={t('artifact.ui.loadingArtifacts', 'Loading artifacts')} />
            ) : props.error ? (
              <EmptyState
                title={props.error}
                action={
                  props.onRetry ? { label: t('artifact.state.retry', 'Try again'), onAction: props.onRetry } : undefined
                }
              />
            ) : (
              <ScrollView ref={scrollRef} style={styles.scroll} contentContainerStyle={styles.scrollBody}>
                {openSection === undefined ? (
                  visibleRecent.length === 0 ? (
                    <EmptyState
                      title={
                        props.query.trim()
                          ? t('artifact.ui.noMatchingFiles', 'No matching files')
                          : t('artifact.ui.noFiles', 'No files yet')
                      }
                      description={t('artifact.ui.emptyHelp', 'Files Po makes in this session show up here.')}
                    />
                  ) : (
                    <View style={styles.list}>
                      {visibleRecent.map(({ item, section }) => (
                        <NativeArtifactSourceRow
                          key={`${section.key}:${item.path}`}
                          item={item}
                          label={item.name}
                          icon={section.icon}
                        />
                      ))}
                      {trackedRecent.length > RECENT_LIMIT ? (
                        <Button
                          variant="outline"
                          onPress={() => props.onRecentExpandedChange(!props.recentExpanded)}
                          style={styles.minTouch}
                        >
                          {props.recentExpanded
                            ? t('artifact.ui.showFewer', 'Show fewer')
                            : t('artifact.ui.showAllCount', 'Show all {count}', { count: trackedRecent.length })}
                        </Button>
                      ) : null}
                    </View>
                  )
                ) : ActivePanel ? (
                  <ActivePanel
                    sessionId={props.sessionId}
                    items={openSection.items}
                    now={props.host.now}
                    query={props.query}
                    openInAuthor={props.host.openInAuthor}
                    Group={NativeArtifactSourceGroup}
                    Tile={NativeArtifactSourceTile}
                    Row={NativeArtifactSourceRow}
                  />
                ) : null}
              </ScrollView>
            )}
          </>
        )}

        <Sheet open={menuOpen} onOpenChange={setMenuOpen}>
          <SheetContent>
            <SheetHeader>
              <SheetTitle>{t('artifact.ui.sourcesTitle', 'Artifact sources')}</SheetTitle>
            </SheetHeader>
            <SheetBody>
              <Pressable
                accessibilityRole="menuitem"
                accessibilityLabel={t('artifact.ui.recent', 'Recent')}
                onPress={() => {
                  props.onOpenKeyChange(null);
                  setMenuOpen(false);
                }}
                style={[styles.menuRow, openSection === undefined ? styles.menuRowActive : null]}
              >
                <ActivityIcon size={16} />
                <Text style={styles.menuLabel}>{t('artifact.ui.recent', 'Recent')}</Text>
                <Text style={styles.menuCount}>{String(trackedRecent.length)}</Text>
              </Pressable>
              {props.sections.map((section) => {
                const Icon = section.icon;
                const total = sectionTotalCount(section);
                const fresh = sectionFreshCount(section, props.host);
                const selected = openSection?.key === section.key;
                return (
                  <Pressable
                    key={section.key}
                    accessibilityRole="menuitem"
                    accessibilityLabel={section.label}
                    onPress={() => {
                      props.onOpenKeyChange(section.key);
                      setMenuOpen(false);
                    }}
                    style={[styles.menuRow, selected ? styles.menuRowActive : null]}
                  >
                    <Icon size={16} />
                    <Text style={styles.menuLabel}>{section.label}</Text>
                    <Text style={[styles.menuCount, fresh > 0 ? styles.freshText : null]}>
                      {countLabel(total, fresh)}
                    </Text>
                  </Pressable>
                );
              })}
            </SheetBody>
          </SheetContent>
        </Sheet>
      </View>
    </NativeSourceHostContext.Provider>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  root: { flex: 1 },
  toolbar: {
    flexDirection: 'row',
    alignItems: 'center',
    justifyContent: 'space-between',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2),
  },
  trigger: {
    minHeight: TOUCH_TARGET_MIN,
    minWidth: TOUCH_TARGET_MIN,
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors.border,
    backgroundColor: theme.colors.panel,
  },
  triggerLabel: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  triggerCount: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.dim,
  },
  freshText: {
    color: theme.colors.green,
    fontWeight: '600',
  },
  searchRow: {
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(3),
    paddingBottom: theme.spacing(2),
  },
  searchInput: { flex: 1, minHeight: TOUCH_TARGET_MIN },
  minTouch: { minHeight: TOUCH_TARGET_MIN, minWidth: TOUCH_TARGET_MIN },
  catchAll: { flex: 1 },
  scroll: { flex: 1 },
  scrollBody: { paddingHorizontal: theme.spacing(3), paddingBottom: theme.spacing(6), gap: theme.spacing(3) },
  list: { gap: theme.spacing(1) },
  group: { gap: theme.spacing(2) },
  groupHead: { flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  groupTitle: { flexShrink: 1, flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2) },
  meta: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.xs, color: theme.colors.dim },
  rowOuter: {
    minHeight: TOUCH_TARGET_MIN,
    flexDirection: 'row',
    alignItems: 'center',
    borderRadius: theme.borderRadius.md,
    borderWidth: 1,
    borderColor: theme.colors['border-soft'],
    backgroundColor: theme.colors.panel,
  },
  rowActive: {
    borderColor: theme.colors.selected,
  },
  rowPress: {
    minHeight: TOUCH_TARGET_MIN,
    flex: 1,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(3),
    paddingVertical: theme.spacing(2),
  },
  rowBody: { flex: 1, minWidth: 0 },
  rowLabel: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.sm, color: theme.colors.hi },
  rowStrong: { fontWeight: '600' },
  rowMeta: { fontFamily: fontOf(theme.fontFamily.sans), fontSize: theme.fontSize.xs, color: theme.colors.dim },
  badgeWrap: { marginLeft: theme.spacing(1) },
  rowAction: {
    minHeight: TOUCH_TARGET_MIN,
    minWidth: TOUCH_TARGET_MIN,
    alignItems: 'center',
    justifyContent: 'center',
  },
  tile: {
    minHeight: TOUCH_TARGET_MIN,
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
    overflow: 'hidden',
    alignItems: 'center',
    justifyContent: 'center',
    backgroundColor: theme.colors.bg,
  },
  tileDot: { position: 'absolute', top: 6, right: 6 },
  tileLabel: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.xs,
    fontWeight: '600',
    color: theme.colors.hi,
  },
  menuRow: {
    minHeight: TOUCH_TARGET_MIN,
    minWidth: TOUCH_TARGET_MIN,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(3),
    paddingHorizontal: theme.spacing(3),
    borderRadius: theme.borderRadius.md,
  },
  menuRowActive: {
    backgroundColor: theme.colors.rail,
  },
  menuLabel: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    color: theme.colors.hi,
  },
  menuCount: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    color: theme.colors.dim,
  },
}));
