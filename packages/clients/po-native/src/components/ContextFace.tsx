import { currentLocale, t } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/web';
import {
  Badge,
  BoxIcon,
  ChevronDownIcon,
  ChevronRightIcon,
  EmptyState,
  fontOf,
  Input,
  LoadingState,
  SearchIcon,
  SheetList,
} from '@agimon-ai/po-native-components';
import {
  type ContextGroup,
  contextGroups,
  inactiveTotal,
  ownerLabel,
  HOST_SLOTS,
  projectedGroups,
  sessionStoreFor,
  slotFills,
  streamedSessions,
  ToolRendererBoundary,
  totalTokens,
} from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { createElement, type ReactNode, useCallback, useMemo, useState } from 'react';
import { FlatList, Pressable, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { contextRows, type ContextRow } from './contextRows';
/** The tilde is the whole caveat in one character: this is arithmetic, not a bill. */
function tokens(value: number | null): string {
  return value === null ? '-' : `~${value.toLocaleString(currentLocale())}`;
}

function sentenceCase(name: string): string {
  return name.charAt(0).toUpperCase() + name.slice(1);
}

/** A row that opens and closes what sits under it, as the cockpit's disclosure rows. */
function Disclosure({
  open,
  onToggle,
  label,
  active,
  badge,
  figure,
  strong,
  nested = false,
}: {
  open: boolean;
  onToggle: () => void;
  label: string;
  active: boolean;
  badge?: string;
  figure: string;
  strong: boolean;
  nested?: boolean;
}) {
  return (
    <Pressable
      accessibilityRole="button"
      accessibilityState={{ expanded: open }}
      accessibilityLabel={t('native.context.rowLabel', '{label}, {figure} tokens', { label, figure })}
      onPress={onToggle}
      style={({ pressed }) => [styles.row, nested && styles.divider, pressed && styles.pressed]}
    >
      {open ? <ChevronDownIcon size={14} color="dim" /> : <ChevronRightIcon size={14} color="dim" />}
      <Text style={styles.name(active)} numberOfLines={1}>
        {label}
      </Text>
      {badge ? (
        <Badge size="sm" style={styles.badge}>
          {badge}
        </Badge>
      ) : null}
      <Text style={styles.figure(strong)}>{figure}</Text>
    </Pressable>
  );
}

export interface ContextFaceViewProps {
  groups: readonly ContextGroup[];
  total: number | null;
  idle: number;
  systemPrompt?: { tokens: number; stage: 'base' | 'effective' };
  estimator?: string;
  /** Plugin sections, drawn under the search as the cockpit draws its context fills. */
  children?: ReactNode;
  /** Use directly under Sheet, rather than under its scrolling SheetContent. */
  sheet?: boolean;
  header?: ReactNode;
  embedded?: boolean;
  /** The session has not reported yet, so an empty composition is not known to be empty. */
  loading?: boolean;
}

/**
 * What the session carries into the model, laid out as the cockpit's Context panel: the active total,
 * a search, the loaded groups and their packages, and the system prompt pinned at the foot.
 */
export function ContextFaceView({
  groups,
  total,
  idle,
  systemPrompt,
  estimator = 'gpt-tokenizer',
  children,
  sheet = false,
  header,
  embedded = false,
  loading = false,
}: ContextFaceViewProps) {
  const [search, setSearch] = useState('');
  const [flipped, setFlipped] = useState<ReadonlySet<string>>(new Set());
  const flip = useCallback(
    (key: string) =>
      setFlipped((current) => {
        const next = new Set(current);
        if (!next.delete(key)) next.add(key);
        return next;
      }),
    [],
  );
  const rows = useMemo(() => contextRows(groups, search, flipped), [groups, search, flipped]);
  const ListRoot = sheet ? SheetList<ContextRow> : FlatList<ContextRow>;
  const renderRow = ({ item: row, index }: { item: ContextRow; index: number }) => {
    let content: ReactNode;
    if (row.kind === 'group') {
      const { group } = row;
      content = (
        <View style={styles.group}>
          <Disclosure
            open={row.open}
            onToggle={() => flip(row.key)}
            label={group.label}
            active={group.items.length === 0 || group.items.some((item) => item.active)}
            badge={sentenceCase(group.kind)}
            figure={tokens(group.tokens)}
            strong
          />
        </View>
      );
    } else if (row.kind === 'owner') {
      const { owner } = row;
      content = (
        <Disclosure
          open={row.open}
          onToggle={() => flip(row.key)}
          label={ownerLabel(owner.owner)}
          active={owner.items.some((item) => item.active)}
          {...(owner.source === 'extension' ? {} : { badge: owner.source })}
          figure={tokens(owner.tokens)}
          strong={false}
          nested
        />
      );
    } else if (row.kind === 'pending') {
      content = <Text style={[styles.meta, styles.pending]}>{row.detail}</Text>;
    } else {
      const { item } = row;
      content = (
        <View style={[styles.items, !row.last && styles.continuedItems]}>
          <View style={styles.item}>
            <Badge size="sm" style={styles.badge}>
              {sentenceCase(item.itemKind)}
            </Badge>
            <Text style={styles.itemName(item.active)} numberOfLines={1}>
              {item.name}
            </Text>
            <Text style={styles.itemFigure(item.active)}>
              {item.active ? tokens(item.tokens) : `(${tokens(item.tokens)})`}
            </Text>
          </View>
        </View>
      );
    }
    return (
      <View style={[styles.rowInset, styles.frame, index === rows.length - 1 && styles.frameBottom]}>{content}</View>
    );
  };
  return (
    <ListRoot
      {...(sheet ? { embedded } : {})}
      data={rows}
      keyExtractor={(row) => row.key}
      renderItem={renderRow}
      initialNumToRender={12}
      maxToRenderPerBatch={12}
      windowSize={5}
      keyboardShouldPersistTaps="handled"
      ListHeaderComponent={
        <>
          {header}
          <View style={styles.header}>
            <View style={styles.summary}>
              <View style={styles.flex}>
                <Text style={styles.meta}>{t('native.context.active', 'Active context')}</Text>
                <View style={styles.totalLine}>
                  <Text style={styles.total}>{tokens(total)}</Text>
                  <Text style={styles.meta}>{t('native.context.tokens', 'tokens')}</Text>
                </View>
              </View>
              {idle > 0 ? (
                <View style={styles.inactive}>
                  <Text style={styles.meta}>{t('native.context.inactive', 'Inactive')}</Text>
                  <Text style={styles.inactiveFigure}>{`+${tokens(idle)}`}</Text>
                </View>
              ) : null}
            </View>
            <View style={styles.search}>
              <Input
                value={search}
                onChangeText={setSearch}
                placeholder={t('native.context.find', 'Find in context')}
                accessibilityLabel={t('native.context.find', 'Find in context')}
                autoCapitalize="none"
                autoCorrect={false}
                returnKeyType="search"
                style={styles.searchInput}
              />
              <View style={styles.searchIcon} pointerEvents="none">
                <SearchIcon size={16} color="dim" />
              </View>
            </View>
            {children}
            {rows.length === 0 ? (
              groups.length === 0 && loading ? (
                <LoadingState size="compact" label={t('native.context.loading', 'Loading context')} />
              ) : groups.length === 0 ? (
                <EmptyState
                  size="compact"
                  icon={<BoxIcon size={16} />}
                  title={t('native.context.empty', 'No composition yet')}
                  description={t(
                    'native.context.empty.detail',
                    'The session reports its preset, modes and domains once it has started.',
                  )}
                />
              ) : (
                <EmptyState
                  size="compact"
                  icon={<SearchIcon size={16} />}
                  title={t('native.context.noMatches', 'No matches')}
                  description={t('native.context.noMatches.detail', 'Try a mode, package, tool or skill name.')}
                  secondaryAction={{
                    label: t('native.context.clearSearch', 'Clear search'),
                    onAction: () => setSearch(''),
                  }}
                />
              )
            ) : (
              <View style={[styles.listHead, styles.frame, styles.frameTop]}>
                <Text style={styles.meta}>{t('native.context.loaded', 'Loaded context')}</Text>
                <Text style={styles.meta}>{t('native.context.estTokens', 'Est. tokens')}</Text>
              </View>
            )}
          </View>
        </>
      }
      ListFooterComponent={
        <View style={styles.footerInset}>
          <View style={styles.foot}>
            {systemPrompt ? (
              <View style={styles.promptRow}>
                <Text style={styles.prompt}>
                  {systemPrompt.stage === 'base'
                    ? t('native.context.systemPromptBase', 'System prompt (base)')
                    : t('native.context.systemPrompt', 'System prompt')}
                </Text>
                <Text style={styles.prompt}>{tokens(systemPrompt.tokens)}</Text>
              </View>
            ) : null}
            <Text style={styles.meta}>
              {t('native.context.estimateNote', 'Token counts are estimates.\n{estimator} BPE · Not a billed total', {
                estimator,
              })}
            </Text>
          </View>
        </View>
      }
    />
  );
}

/** The live session's composition, as the cockpit's Context panel reads it, with the plugins' `context` fills. */
export function ContextFace({
  sessionId,
  slotProps,
  sheet = false,
  header,
  embedded = false,
}: {
  sessionId: string;
  slotProps: WebPluginSlotProps;
  sheet?: boolean;
  header?: ReactNode;
  embedded?: boolean;
}) {
  const statuses = useStore(sessionStoreFor(sessionId), (state) => state.statuses);
  const widgets = useStore(sessionStoreFor(sessionId), (state) => state.widgets);
  const projection = useStore(sessionStoreFor(sessionId), (state) => state.modes);
  const context = useStore(sessionStoreFor(sessionId), (state) => state.context);
  const allGroups = context ? projectedGroups(context) : contextGroups(statuses, widgets, projection);
  // MCP servers and tools render in their dedicated HOST_SLOTS.context section; keep totals across all groups.
  const groups = allGroups.filter((group) => !group.items.some((item) => item.source === 'mcp'));
  // A session whose transcript has not been read yet has not reported its composition either.
  const loaded = useStore(streamedSessions, (state) => state.has(sessionId));
  return (
    <ContextFaceView
      loading={!loaded}
      sheet={sheet}
      header={header}
      embedded={embedded}
      groups={groups}
      total={context?.requestTokens ?? totalTokens(allGroups)}
      idle={inactiveTotal(allGroups)}
      {...(context?.systemPrompt ? { systemPrompt: context.systemPrompt } : {})}
      {...(context?.estimator ? { estimator: context.estimator } : {})}
    >
      {slotFills(HOST_SLOTS.context, slotProps.sessionId).map((fill) => {
        const Component = fill.component;
        return Component ? (
          <ToolRendererBoundary key={`${fill.pluginId}:${fill.id}`} toolName={fill.id}>
            {(failed) => (failed ? null : createElement(Component, slotProps))}
          </ToolRendererBoundary>
        ) : null;
      })}
    </ContextFaceView>
  );
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  const text = (size: 'sm' | 'base', color: string) => ({
    fontFamily: sans,
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    header: { gap: theme.spacing(3), padding: theme.spacing(4), paddingBottom: 0 },
    footerInset: { padding: theme.spacing(4), paddingTop: theme.spacing(3) },
    rowInset: { marginHorizontal: theme.spacing(4) },
    frame: { borderLeftWidth: 1, borderRightWidth: 1, borderColor: theme.colors['border-soft'] },
    frameTop: {
      borderTopWidth: 1,
      borderTopLeftRadius: theme.borderRadius.lg,
      borderTopRightRadius: theme.borderRadius.lg,
      overflow: 'hidden',
    },
    frameBottom: {
      borderBottomWidth: 1,
      borderBottomLeftRadius: theme.borderRadius.lg,
      borderBottomRightRadius: theme.borderRadius.lg,
      overflow: 'hidden',
    },
    continuedItems: { marginBottom: 0 },
    flex: { flex: 1, minWidth: 0 },
    meta: { ...text('sm', theme.colors.dim), lineHeight: theme.lineHeightRelaxed.sm },
    summary: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      padding: theme.spacing(3),
      borderRadius: theme.borderRadius.lg,
      borderWidth: 1,
      borderColor: theme.colors['border-soft'],
      backgroundColor: theme.colors.panel,
    },
    totalLine: { flexDirection: 'row', alignItems: 'baseline', flexWrap: 'wrap', gap: theme.spacing(2) },
    total: {
      fontFamily: sans,
      fontSize: theme.fontSize['3xl'],
      lineHeight: theme.lineHeight['3xl'],
      fontWeight: theme.fontWeight.semibold,
      fontVariant: ['tabular-nums'],
      color: theme.colors.hi,
    },
    inactive: { paddingLeft: theme.spacing(3), borderLeftWidth: 1, borderLeftColor: theme.colors.border },
    inactiveFigure: {
      ...text('base', theme.colors.dim),
      fontSize: theme.fontSize.lg,
      lineHeight: theme.lineHeight.lg,
      fontWeight: theme.fontWeight.medium,
      fontVariant: ['tabular-nums'],
    },
    search: { justifyContent: 'center' },
    searchInput: { paddingLeft: theme.spacing(9) },
    searchIcon: { position: 'absolute', left: theme.spacing(3) },
    listHead: {
      flexDirection: 'row',
      justifyContent: 'space-between',
      paddingHorizontal: theme.spacing(3),
      paddingVertical: theme.spacing(3),
    },
    group: { borderTopWidth: 1, borderTopColor: theme.colors['border-soft'] },
    divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors['border-soft'] },
    row: {
      minHeight: 48,
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingHorizontal: theme.spacing(3),
    },
    pressed: { backgroundColor: theme.colors.deep },
    // Badge pins itself to the top of a row; these rows centre it on the name.
    badge: { alignSelf: 'center' },
    name: (active: boolean) => ({
      ...text('base', active ? theme.colors.hi : theme.colors.dim),
      flex: 1,
      fontWeight: theme.fontWeight.semibold,
    }),
    figure: (strong: boolean) => ({
      ...text('sm', strong ? theme.colors.text : theme.colors.dim),
      minWidth: 64,
      textAlign: 'right',
      fontVariant: ['tabular-nums'],
      fontWeight: strong ? theme.fontWeight.semibold : theme.fontWeight.regular,
    }),
    pending: { paddingHorizontal: theme.spacing(3), paddingBottom: theme.spacing(3) },
    // Items sit behind a rule, under the package that registered them.
    items: {
      marginLeft: theme.spacing(6),
      marginBottom: theme.spacing(2),
      paddingLeft: theme.spacing(2),
      borderLeftWidth: 1,
      borderLeftColor: theme.colors.border,
    },
    item: {
      minHeight: 40,
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      paddingRight: theme.spacing(3),
    },
    itemName: (active: boolean) => ({ ...text('base', active ? theme.colors.hi : theme.colors.dim), flex: 1 }),
    itemFigure: (active: boolean) => ({
      ...text('sm', active ? theme.colors.text : theme.colors.dim),
      minWidth: 64,
      textAlign: 'right',
      fontVariant: ['tabular-nums'],
      fontWeight: active ? theme.fontWeight.semibold : theme.fontWeight.regular,
    }),
    foot: {
      gap: theme.spacing(2),
      paddingTop: theme.spacing(3),
      borderTopWidth: 1,
      borderTopColor: theme.colors.border,
    },
    promptRow: { flexDirection: 'row', justifyContent: 'space-between', gap: theme.spacing(2) },
    prompt: { ...text('sm', theme.colors.text), fontVariant: ['tabular-nums'] },
  };
});
