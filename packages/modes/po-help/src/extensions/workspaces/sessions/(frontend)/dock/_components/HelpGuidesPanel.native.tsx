import { useT } from '@agimon-ai/po-core/native';
import type { WebPluginSlotProps } from '@agimon-ai/po-core/native';
import type { SlotDataFill } from '@agimon-ai/po-core/web';
import {
  Button,
  ChevronDownIcon,
  ChevronRightIcon,
  EmptyState,
  fontOf,
  Input,
  SheetList,
} from '@agimon-ai/po-native-components';
import type { PoNativeTheme } from '@agimon-ai/po-theme';
import { useState, type ReactNode } from 'react';
import { FlatList, Pressable, Text, View } from 'react-native';
import { StyleSheet, useUnistyles } from 'react-native-unistyles';

import { helpGuidesSlot, type HelpGuideSet } from '../../../../../../types/helpGuides';
import { helpGuideCategories, helpGuidesView } from '../_lib/helpGuidesView';
import { BrainSummaryContainer } from './BrainSummary.native';

type Group = SlotDataFill<HelpGuideSet>;
/** A list row: a category with its groups while browsing, or one bare group in a flat list. */
type Block = { key: string; label?: string; expanded?: boolean; groups: readonly Group[] };

export function HelpGuidesFace(props: WebPluginSlotProps) {
  const t = useT();
  const [showBrain, setShowBrain] = useState(false);
  return (
    <HelpGuidesPanel
      key={props.sessionId}
      fills={props.slotData(helpGuidesSlot)}
      header={
        <>
          {props.dockHeader}
          {props.sessionId ? (
            <>
              <Button onPress={() => setShowBrain((open) => !open)}>
                {showBrain ? t('help.ui.hideBrain', 'Hide Brain') : t('help.ui.openBrain', 'Open Brain')}
              </Button>
              {showBrain ? <BrainSummaryContainer sessionId={props.sessionId} /> : null}
            </>
          ) : null}
        </>
      }
      sheet
    />
  );
}

export function HelpGuidesPanel({
  fills,
  initialQuery = '',
  initialExpanded,
  header,
  sheet = false,
}: {
  fills: readonly SlotDataFill<HelpGuideSet>[];
  initialQuery?: string;
  initialExpanded?: readonly [string, string, string];
  header?: ReactNode;
  sheet?: boolean;
}) {
  const t = useT();
  const { theme } = useUnistyles();
  const [query, setQuery] = useState(initialQuery);
  const [open, setOpen] = useState(initialExpanded ? JSON.stringify(initialExpanded) : '');
  const [openCategories, setOpenCategories] = useState<readonly string[]>();
  const groups = helpGuidesView(fills, query, t);
  const categories = helpGuideCategories(groups, t);
  // Browsing shows categories. A search, or a catalog with a single category, stays one flat list.
  const browsing = query.trim() === '' && categories.length > 1;
  const firstOpen =
    categories.find((category) =>
      category.groups.some((group) => initialExpanded?.[0] === group.pluginId && initialExpanded[1] === group.id),
    ) ?? categories[0];
  const openIds = openCategories ?? (firstOpen ? [firstOpen.id] : []);
  const blocks: Block[] = browsing
    ? categories.map((category) => ({
        key: category.id,
        label: category.label,
        expanded: openIds.includes(category.id),
        groups: category.groups,
      }))
    : groups.map((group) => ({ key: JSON.stringify([group.pluginId, group.id]), groups: [group] }));
  const hasGuides = fills.some((fill) => fill.data.guides.length);
  const List = sheet ? SheetList<Block> : FlatList<Block>;
  const guideRows = (group: Group) =>
    group.data.guides.map((guide, index) => {
      const key = JSON.stringify([group.pluginId, group.id, guide.id]);
      const expanded = key === open;
      return (
        <View key={key} style={index ? styles.separated : undefined}>
          <Pressable
            accessibilityRole="button"
            accessibilityLabel={guide.question}
            accessibilityState={{ expanded }}
            aria-expanded={expanded}
            onPress={() => setOpen(expanded ? '' : key)}
            style={styles.trigger}
          >
            <Text style={styles.question}>{guide.question}</Text>
            {expanded ? <ChevronDownIcon size={16} /> : <ChevronRightIcon size={16} />}
          </Pressable>
          {expanded ? (
            <Text selectable style={styles.answer}>
              {guide.answer}
            </Text>
          ) : null}
        </View>
      );
    });
  return (
    <View style={styles.panel}>
      <List
        {...(sheet ? { embedded: true } : {})}
        style={styles.list}
        data={blocks}
        keyExtractor={(block) => block.key}
        keyboardShouldPersistTaps="handled"
        ListHeaderComponent={
          <>
            {header}
            <View style={styles.search}>
              <Input
                accessibilityLabel={t('help.ui.searchHelp', 'Search help')}
                placeholder={t('help.ui.searchHelp', 'Search help')}
                placeholderTextColor={theme.colors.dim}
                value={query}
                onChangeText={setQuery}
                autoCapitalize="none"
              />
            </View>
          </>
        }
        ListEmptyComponent={
          <View style={styles.empty}>
            <EmptyState
              title={
                hasGuides
                  ? t('help.ui.noMatchingGuides', 'No matching guides')
                  : t('help.ui.noHelpGuidesYet', 'No help guides yet')
              }
              description={
                hasGuides
                  ? t('help.ui.tryADifferentWordOrAPackageName', 'Try a different word or a package name.')
                  : t(
                      'help.ui.guidesFromThisSessionSPluginsWillAppearHere',
                      'Guides from this session’s plugins will appear here.',
                    )
              }
            />
          </View>
        }
        ListFooterComponent={<View style={styles.footer} />}
        renderItem={({ item: block, index }) => {
          const label = block.label;
          if (label === undefined)
            return (
              <View style={[styles.group, index === 0 && styles.firstGroup]}>
                <Text accessibilityRole="header" style={styles.heading}>
                  {block.groups[0]?.data.label}
                </Text>
                {block.groups.flatMap(guideRows)}
              </View>
            );
          return (
            <View style={[styles.category, index > 0 && styles.separated]}>
              <Pressable
                accessibilityRole="button"
                accessibilityLabel={label}
                accessibilityState={{ expanded: block.expanded }}
                aria-expanded={block.expanded}
                onPress={() =>
                  setOpenCategories(block.expanded ? openIds.filter((id) => id !== block.key) : [...openIds, block.key])
                }
                style={styles.categoryTrigger}
              >
                <Text style={[styles.heading, styles.grow]}>{label}</Text>
                {block.expanded ? <ChevronDownIcon size={16} /> : <ChevronRightIcon size={16} />}
              </Pressable>
              {block.expanded
                ? block.groups.map((group) => (
                    <View key={JSON.stringify([group.pluginId, group.id])} style={styles.nested}>
                      <Text accessibilityRole="header" style={styles.topic}>
                        {group.data.label}
                      </Text>
                      {guideRows(group)}
                    </View>
                  ))
                : null}
            </View>
          );
        }}
      />
    </View>
  );
}

const styles = StyleSheet.create((theme: PoNativeTheme) => ({
  panel: { flex: 1, backgroundColor: theme.colors.rail },
  list: { flex: 1 },
  search: { padding: theme.spacing(3), borderBottomWidth: 1, borderBottomColor: theme.colors['border-soft'] },
  empty: { padding: theme.spacing(3) },
  footer: { height: theme.spacing(3) },
  group: { marginHorizontal: theme.spacing(3), marginTop: theme.spacing(5), gap: theme.spacing(1) },
  firstGroup: { marginTop: theme.spacing(3) },
  category: { marginHorizontal: theme.spacing(3) },
  categoryTrigger: {
    minHeight: 48,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingVertical: theme.spacing(3),
  },
  grow: { flex: 1 },
  nested: { paddingLeft: theme.spacing(3), paddingBottom: theme.spacing(4) },
  topic: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.dim,
    fontSize: theme.fontSize.sm,
    fontWeight: theme.fontWeight.semibold,
    lineHeight: theme.lineHeight.sm,
  },
  heading: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.hi,
    fontSize: theme.fontSize.lg,
    fontWeight: theme.fontWeight.semibold,
    lineHeight: theme.lineHeight.lg,
  },
  trigger: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingVertical: theme.spacing(2),
  },
  question: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.hi,
    fontSize: theme.fontSize.base,
    fontWeight: theme.fontWeight.medium,
    lineHeight: theme.lineHeightRelaxed.base,
  },
  answer: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.text,
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    paddingBottom: theme.spacing(2),
  },
  separated: { borderTopWidth: 1, borderTopColor: theme.colors['border-soft'] },
}));
