import { useLocale, useT } from '@agimon-ai/po-core/native';
import {
  AgentAvatar,
  Badge,
  Button,
  ChevronRightIcon,
  EmptyState,
  fontOf,
  InfoStrip,
  Input,
  LoadingState,
  SearchIcon,
  SectionLabel,
  Select,
} from '@agimon-ai/po-native-components';
import { useState } from 'react';
import { Pressable, SectionList, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import type {} from '../../../types/unistyles.native';
import type { SocialProfileItem } from './profileSocialTypes';

export type DirectoryProfile = Pick<SocialProfileItem, 'name' | 'displayName' | 'role' | 'source' | 'icon'> & {
  isDefault?: boolean;
};

export interface DirectoryComputer {
  id: string;
  label: string;
  /** Unset until this computer answers. */
  profiles?: readonly DirectoryProfile[];
  unavailable?: boolean;
}

export interface ProfileDirectoryProps {
  computers: readonly DirectoryComputer[];
  onOpen: (name: string, computerId: string) => void;
  onManage: (computerId: string) => void;
  onRetry: () => void;
  initialQuery?: string;
  initialComputer?: string;
  pickerOpen?: boolean;
}

const ALL_COMPUTERS = '';
/** A shorter list is quicker to scan than to search. */
const SEARCHABLE_FROM = 8;

function matches(profile: DirectoryProfile, needle: string): boolean {
  return [profile.displayName, profile.name, profile.role, profile.source].some((value) =>
    value?.toLocaleLowerCase().includes(needle),
  );
}

/** Every profile on the person's computers, grouped by computer. Each catalog arrives whole, so the list only windows. */
export function ProfileDirectory({
  computers,
  onOpen,
  onManage,
  onRetry,
  initialQuery = '',
  initialComputer = ALL_COMPUTERS,
  pickerOpen = false,
}: ProfileDirectoryProps) {
  const t = useT();
  const locale = useLocale();
  const [query, setQuery] = useState(initialQuery);
  const [chosen, setChosen] = useState(initialComputer);
  // A chosen computer can be unpaired while the page is open.
  const computerId = computers.some(({ id }) => id === chosen) ? chosen : ALL_COMPUTERS;
  const needle = query.trim().toLocaleLowerCase();
  const inScope = computers.filter(({ id }) => computerId === ALL_COMPUTERS || id === computerId);
  // A computer without profiles stays listed, so its first one can be created from Manage.
  const sections = inScope.flatMap(({ id, label, profiles, unavailable }) => {
    if (!profiles || (unavailable && profiles.length === 0)) return [];
    const data = needle ? profiles.filter((profile) => matches(profile, needle)) : profiles;
    return needle && data.length === 0 ? [] : [{ id, label, data }];
  });
  const loading = inScope.some(({ profiles, unavailable }) => !profiles && !unavailable);
  const missing = computers.filter(({ unavailable }) => unavailable);
  const number = new Intl.NumberFormat(locale);
  const countLabel = (count: number) =>
    count === 1
      ? t('profile.directory.countOne', '{count} profile', { count: number.format(count) })
      : t('profile.directory.countMany', '{count} profiles', { count: number.format(count) });

  return (
    <View style={styles.screen}>
      <View style={styles.controls}>
        <View>
          <Input
            value={query}
            onChangeText={setQuery}
            placeholder={t('profile.directory.search', 'Search profiles')}
            accessibilityLabel={t('profile.directory.search', 'Search profiles')}
            autoCapitalize="none"
            returnKeyType="search"
            clearButtonMode="while-editing"
            style={styles.search}
          />
          <View pointerEvents="none" style={styles.searchIcon}>
            <SearchIcon size={16} color="dim" />
          </View>
        </View>
        <View style={styles.filterRow}>
          <Text style={styles.filterLabel}>{t('profile.directory.computer', 'Computer')}</Text>
          <Select
            title={t('profile.directory.filter', 'Filter by computer')}
            value={computerId}
            onValueChange={setChosen}
            options={[
              { value: ALL_COMPUTERS, label: t('profile.directory.allComputers', 'All computers') },
              ...computers.map(({ id, label, profiles, unavailable }) => ({
                value: id,
                label,
                detail: unavailable
                  ? t('profile.directory.unavailable', 'Not answering')
                  : profiles && countLabel(profiles.length),
              })),
            ]}
            searchPlaceholder={
              computers.length >= SEARCHABLE_FROM
                ? t('profile.directory.searchComputers', 'Search computers')
                : undefined
            }
            defaultOpen={pickerOpen}
          />
        </View>
        {missing.length > 0 ? (
          <InfoStrip
            message={t('profile.ui.profilesUnavailableOnHosts', 'Some profiles are unavailable on {hosts}.', {
              hosts: missing.map(({ label }) => label).join(', '),
            })}
            actionLabel={t('profile.ui.tryAgain', 'Try again')}
            onAction={onRetry}
          />
        ) : null}
      </View>
      <SectionList
        style={styles.list}
        contentContainerStyle={styles.listContent}
        sections={sections}
        keyExtractor={(profile) => profile.name}
        initialNumToRender={16}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        stickySectionHeadersEnabled
        renderSectionHeader={({ section }) => (
          <View style={styles.sectionHeader}>
            <SectionLabel style={styles.sectionTitle} numberOfLines={1}>
              {section.label}
            </SectionLabel>
            <Text style={styles.count} accessibilityLabel={countLabel(section.data.length)}>
              {number.format(section.data.length)}
            </Text>
            <View style={styles.spacer} />
            <Button
              variant="ghost"
              size="sm"
              accessibilityLabel={t('profile.ui.manageOnHost', 'Manage profiles on {host}', { host: section.label })}
              onPress={() => onManage(section.id)}
            >
              {t('profile.directory.manage', 'Manage')}
            </Button>
          </View>
        )}
        renderSectionFooter={({ section }) =>
          section.data.length === 0 ? (
            <Text style={styles.emptySection}>{t('profile.ui.noProfilesYet', 'No profiles yet')}</Text>
          ) : null
        }
        renderItem={({ item, index, section }) => (
          <Pressable
            accessibilityRole="button"
            onPress={() => onOpen(item.name, section.id)}
            style={({ pressed }) => [styles.row, pressed && styles.pressed]}
          >
            <AgentAvatar name={item.displayName} seed={item.name} image={item.icon} size="xl" />
            <View style={[styles.rowBody, index > 0 && styles.divider]}>
              <View style={styles.rowText}>
                <Text style={styles.name} numberOfLines={2}>
                  {item.displayName}
                </Text>
                <Text style={styles.meta} numberOfLines={2}>
                  {item.role ? `${item.role} · ${item.source}` : item.source}
                </Text>
              </View>
              {item.isDefault ? (
                <View>
                  <Badge tone="green" size="xs">
                    {t('profile.ui.default', 'Default')}
                  </Badge>
                </View>
              ) : null}
              <ChevronRightIcon size={16} color="faint" />
            </View>
          </Pressable>
        )}
        ListFooterComponent={
          loading ? (
            <LoadingState
              label={t('profile.ui.loadingProfiles', 'Loading profiles…')}
              rows={sections.length > 0 ? 2 : 6}
              style={styles.loading}
            />
          ) : undefined
        }
        ListEmptyComponent={
          needle && !loading ? (
            <EmptyState
              icon={<SearchIcon size={20} />}
              title={t('profile.directory.noMatch', 'No profiles match')}
              description={t('profile.directory.noMatchHint', 'Try a shorter word or another computer.')}
              secondaryAction={{
                label: t('profile.directory.clear', 'Clear search and filter'),
                onAction: () => {
                  setQuery('');
                  setChosen(ALL_COMPUTERS);
                },
              }}
            />
          ) : undefined
        }
      />
    </View>
  );
}

const styles = StyleSheet.create((theme) => ({
  screen: { flex: 1, backgroundColor: theme.colors.bg },
  controls: {
    gap: theme.spacing(3),
    paddingHorizontal: theme.spacing(4),
    paddingTop: theme.spacing(4),
    paddingBottom: theme.spacing(2),
  },
  search: { paddingLeft: theme.spacing(9) },
  searchIcon: { position: 'absolute', left: theme.spacing(3), top: 0, bottom: 0, justifyContent: 'center' },
  filterRow: { minHeight: 44, flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' },
  filterLabel: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  loading: { paddingHorizontal: theme.spacing(4) },
  list: { flex: 1 },
  listContent: { flexGrow: 1, paddingBottom: theme.spacing(12) },
  sectionHeader: {
    minHeight: 44,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingHorizontal: theme.spacing(4),
    paddingTop: theme.spacing(2),
    backgroundColor: theme.colors.bg,
  },
  sectionTitle: { flexShrink: 1, color: theme.colors.hi },
  spacer: { flex: 1 },
  count: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
  emptySection: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
    paddingHorizontal: theme.spacing(4),
    paddingVertical: theme.spacing(2),
  },
  row: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3), paddingLeft: theme.spacing(4) },
  pressed: { backgroundColor: theme.colors['border-soft'] },
  rowBody: {
    flex: 1,
    minWidth: 0,
    minHeight: 64,
    flexDirection: 'row',
    alignItems: 'center',
    gap: theme.spacing(2),
    paddingVertical: theme.spacing(2.5),
    marginRight: theme.spacing(4),
  },
  divider: { borderTopWidth: StyleSheet.hairlineWidth, borderTopColor: theme.colors['border-soft'] },
  rowText: { flex: 1, minWidth: 0, gap: theme.spacing(0.5) },
  name: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
    fontWeight: theme.fontWeight.semibold,
    color: theme.colors.hi,
  },
  meta: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
    color: theme.colors.dim,
  },
}));
