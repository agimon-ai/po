import {
  Button,
  EmptyState,
  fontOf,
  InfoStrip,
  Input,
  KebabIcon,
  Panel,
  SearchIcon,
} from '@agimon-ai/po-native-components';
import { settingsDirectoryFixture } from '@agimon-ai/po-web-dashboard/testing';
import { useState } from 'react';
import { KeyboardAvoidingView, Platform, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { PhoneFrame, type DesignScheme } from './designFrame';
import { Group, NavRow, Row } from './SettingsScreen';
import { WorkspaceDefaultsScreen } from './WorkspaceSettingsScreen';

type DirectoryItem = ReturnType<typeof settingsDirectoryFixture>[number]['items'][number];
type Context = 'online' | 'offline' | 'all' | 'cloud';
const noop = () => undefined;

/** Reuses the existing defaults interior, without enabling writes in this directory target. */
function DefaultsPreview() {
  return (
    <WorkspaceDefaultsScreen
      settings={{
        repository: { id: 'sample-site', name: 'sample-site', path: '/Users/dev/workspace/sample-site', active: true },
        hash: 'directory-preview',
        catalogs: {
          presets: [{ name: 'copilot', description: 'Interactive development' }],
          domains: [{ name: 'development', description: 'Coding tools' }],
          profiles: [{ name: 'ponytail' }],
        },
        selection: {
          preset: { effective: 'copilot', origin: 'host' },
          domains: { effective: ['development'], origin: 'host' },
          profile: { effective: 'ponytail', origin: 'default' },
        },
      }}
      changes={{}}
      busy
      note=""
      onChange={noop}
      onSave={noop}
      onDiscard={noop}
      onRetry={noop}
    />
  );
}

function Directory({
  scheme = 'light',
  initialQuery = '',
  context: requested = 'online',
  initialDestination,
}: {
  scheme?: DesignScheme;
  initialQuery?: string;
  context?: Context;
  initialDestination?: string;
}) {
  const [query, setQuery] = useState(initialQuery);
  // Stage A target: All hosts asks for a computer inline instead of pointing at the host menu.
  const [chosen, setChosen] = useState<string>();
  const context: Context = requested === 'all' && chosen !== undefined ? 'online' : requested;
  const [stack, setStack] = useState<DirectoryItem[]>(() => {
    const item = settingsDirectoryFixture('mobile', initialQuery, context)
      .flatMap((group) => group.items)
      .find((entry) => entry.id === initialDestination && !entry.disabled);
    return item ? [item] : [];
  });
  const destination = stack.at(-1);
  const searching = query.trim().length > 0;
  const groups = settingsDirectoryFixture('mobile', query, context);
  const results = groups.flatMap((group) => group.items);
  const unavailable =
    context === 'offline'
      ? 'Studio Mac is offline. Reconnect to browse its settings. This phone and your account are still available.'
      : undefined;
  const picking = context === 'all';

  const renderItem = (groupId: string, item: DirectoryItem, index: number, count: number) => {
    const blocked = item.disabled;
    const detail = [
      searching || destination ? item.detail : undefined,
      searching && !destination ? item.path : undefined,
      searching || !unavailable || (groupId !== 'host' && groupId !== 'workspace') ? item.reason : undefined,
    ]
      .filter(Boolean)
      .join('\n');
    if (blocked) {
      return (
        <View key={`${groupId}/${item.id}`} accessibilityState={{ disabled: true }}>
          <Row title={item.label} description={detail || undefined} last={index === count - 1} />
        </View>
      );
    }
    return (
      <NavRow
        key={`${groupId}/${item.id}`}
        title={item.label}
        value={detail || undefined}
        onPress={() => setStack((current) => [...current, item])}
        last={index === count - 1}
      />
    );
  };

  return (
    <PhoneFrame scheme={scheme}>
      <KeyboardAvoidingView style={styles.shell} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        {/* Story-only stack shell. Production keeps its existing native stack header. */}
        <View style={styles.header}>
          <View style={styles.headerRow}>
            {destination ? (
              <Button
                variant="ghost"
                size="lg"
                accessibilityLabel={
                  stack.length > 1 ? 'Back to Plugins' : searching ? 'Back to results' : 'Back to Settings'
                }
                onPress={() => setStack((current) => current.slice(0, -1))}
              >
                Back
              </Button>
            ) : null}
            <Text accessibilityRole="header" style={styles.title}>
              {destination?.label ?? 'Settings'}
            </Text>
          </View>
        </View>
        {destination ? (
          <View style={styles.destination}>
            <View style={styles.previewNotice}>
              <Text style={styles.caption}>Illustrative preview only. No settings are changed.</Text>
              <Text style={styles.caption}>{destination.path}</Text>
              {destination.id === 'appearance' ? (
                <Text style={styles.caption}>
                  Theme stays on this phone. Background and layout follow the scope shown beside each.
                </Text>
              ) : null}
              {destination.reason ? <Text style={styles.caption}>{destination.reason}</Text> : null}
            </View>
            {destination.id === 'defaults' ? (
              <DefaultsPreview />
            ) : (
              <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
                <Text style={styles.caption}>{destination.detail}</Text>
                {destination.id === 'appearance' ? (
                  <>
                    <Group label="Theme · This phone">
                      <NavRow title="Po Bloom (light)" value="Applies straight away" onPress={noop} last />
                    </Group>
                    <Group label="Background · Host (Studio Mac)">
                      <NavRow title="Plain" value="Just the theme colour" onPress={noop} last />
                    </Group>
                    <Group label="Layout · Host or Workspace">
                      <NavRow title="Elegant" value="Studio Mac (default)" onPress={noop} last />
                    </Group>
                  </>
                ) : null}
                {destination.id === 'computers' ? (
                  // Stage A target: Forget lives behind each computer's overflow action sheet, never inline.
                  <Group label="Paired computers">
                    {[
                      { name: 'Studio Mac', detail: 'Online · this phone uses it by default' },
                      { name: 'Travel laptop', detail: 'Online · last used 2 hours ago' },
                    ].map((computer, index) => (
                      <Row key={computer.name} title={computer.name} description={computer.detail} last={index === 1}>
                        <Button
                          variant="ghost"
                          size="icon-md"
                          accessibilityLabel={`More actions for ${computer.name}`}
                          onPress={noop}
                        >
                          <KebabIcon size={18} />
                        </Button>
                      </Row>
                    ))}
                  </Group>
                ) : null}
              </ScrollView>
            )}
          </View>
        ) : (
          <View style={styles.destination}>
            <View style={styles.search}>
              <View style={styles.searchField}>
                <Input
                  value={query}
                  onChangeText={setQuery}
                  placeholder="Search settings"
                  accessibilityLabel="Search settings"
                  returnKeyType="search"
                  autoCorrect={false}
                  autoCapitalize="none"
                />
              </View>
              {searching && results.length > 0 ? (
                <Button
                  variant="ghost"
                  size="lg"
                  accessibilityLabel="Clear settings search"
                  onPress={() => setQuery('')}
                >
                  Clear
                </Button>
              ) : null}
            </View>
            <ScrollView
              contentContainerStyle={styles.content}
              keyboardShouldPersistTaps="handled"
              keyboardDismissMode="on-drag"
            >
              {unavailable ? <InfoStrip message={unavailable} /> : null}
              {picking && !searching ? (
                <Group label="Choose a computer">
                  <NavRow title="Studio Mac" value="This Mac · online" onPress={() => setChosen('studio')} />
                  <NavRow
                    title="Travel laptop"
                    value="Online · last used 2 hours ago"
                    onPress={() => setChosen('travel')}
                    last
                  />
                </Group>
              ) : null}
              {searching ? (
                <Text style={styles.caption} accessibilityLiveRegion="polite">
                  {results.length === 1 ? '1 result' : `${results.length} results`}
                </Text>
              ) : null}
              {searching && results.length === 0 ? (
                <EmptyState
                  icon={<SearchIcon size={20} />}
                  title="No settings match"
                  description={`Nothing matches “${query}”. Try a shorter word or clear your search.`}
                  secondaryAction={{ label: 'Clear search', onAction: () => setQuery('') }}
                />
              ) : searching ? (
                <View style={styles.results}>
                  <Group label="Search results">
                    {groups
                      .flatMap((group) => group.items.map((item) => ({ groupId: group.id, item })))
                      .map(({ groupId, item }, index) => renderItem(groupId, item, index, results.length))}
                  </Group>
                </View>
              ) : (
                groups
                  .filter(
                    (group) =>
                      group.items.length > 0 && !(picking && (group.id === 'host' || group.id === 'workspace')),
                  )
                  .map((group) => (
                    <Group key={group.id} label={group.label}>
                      {group.items.map((item, index) => renderItem(group.id, item, index, group.items.length))}
                    </Group>
                  ))
              )}
            </ScrollView>
          </View>
        )}
      </KeyboardAvoidingView>
    </PhoneFrame>
  );
}

const styles = StyleSheet.create((theme) => ({
  shell: { flex: 1, backgroundColor: theme.colors.bg },
  header: {
    padding: theme.spacing(4),
    gap: theme.spacing(2),
    borderBottomWidth: StyleSheet.hairlineWidth,
    borderBottomColor: theme.colors['border-soft'],
  },
  headerRow: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), minHeight: 44 },
  title: {
    flex: 1,
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.medium,
    color: theme.colors.hi,
  },
  caption: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.dim,
  },
  content: { padding: theme.spacing(4), paddingBottom: theme.spacing(10), gap: theme.spacing(5) },
  search: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(2), padding: theme.spacing(4) },
  searchField: { flex: 1 },
  results: { gap: theme.spacing(2) },
  destination: { flex: 1 },
  previewNotice: { padding: theme.spacing(4), gap: theme.spacing(2) },
  noticeSaved: {
    padding: theme.spacing(3),
    backgroundColor: theme.colors['tint-green'],
    borderColor: theme.colors['edge-green'],
  },
  noticeDeferred: {
    padding: theme.spacing(3),
    backgroundColor: theme.colors['tint-yellow'],
    borderColor: theme.colors['edge-yellow'],
  },
  formField: { width: 140 },
  noticeText: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeightRelaxed.sm,
    color: theme.colors.text,
  },
}));

/** Stage A target: a confirmed Global save reads jade; a save still waiting on a computer reads yellow. */
function GlobalNoticeTonesTarget({ scheme = 'light' }: { scheme?: DesignScheme }) {
  return (
    <PhoneFrame scheme={scheme}>
      <ScrollView style={styles.shell} contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={styles.title}>
          Account & preferences
        </Text>
        <Group label="Saved everywhere">
          <Panel style={styles.noticeSaved}>
            <Text accessibilityLiveRegion="polite" style={styles.noticeText}>
              Saved. Your computers use this from their next session.
            </Text>
          </Panel>
        </Group>
        <Group label="Waiting on a computer">
          <Panel style={styles.noticeDeferred}>
            <Text accessibilityLiveRegion="polite" style={styles.noticeText}>
              Saved to your account. Travel laptop is offline and picks this up when it reconnects.
            </Text>
          </Panel>
        </Group>
      </ScrollView>
    </PhoneFrame>
  );
}

/** Stage A target: the Global form on the phone, the same fields as web, with YAML behind Advanced. */
function GlobalFormTarget({ scheme = 'light', notice }: { scheme?: DesignScheme; notice?: 'deferred' | 'conflict' }) {
  return (
    <PhoneFrame scheme={scheme}>
      <KeyboardAvoidingView style={styles.shell} behavior={Platform.OS === 'ios' ? 'padding' : undefined}>
        <ScrollView contentContainerStyle={styles.content} keyboardShouldPersistTaps="handled">
          <Text accessibilityRole="header" style={styles.title}>
            Account & preferences
          </Text>
          <Text style={styles.caption}>Shared by all your computers. Any host or workspace can override them.</Text>
          <Group label="Global">
            <Row title="Name" description="How Po refers to you in new conversations.">
              <View style={styles.formField}>
                <Input value="Alex" accessibilityLabel="Name" onChangeText={noop} />
              </View>
            </Row>
            <NavRow title="Voice language" value="English (en)" onPress={noop} />
            <NavRow title="Default modes" value="Plan, Code" onPress={noop} />
            <NavRow title="Account sign-in" value="alex@example.com" onPress={noop} last />
          </Group>
          {notice === 'deferred' ? (
            <Panel style={styles.noticeDeferred}>
              <Text accessibilityLiveRegion="polite" style={styles.noticeText}>
                Saved to your account. Travel laptop is offline and picks this up when it reconnects.
              </Text>
            </Panel>
          ) : null}
          {notice === 'conflict' ? (
            <InfoStrip
              message="Another device saved first. Your changes are kept here."
              actionLabel="Reload"
              onAction={noop}
            />
          ) : null}
          <Button size="lg" onPress={noop}>
            Save preferences
          </Button>
          <NavRow title="Advanced: edit as YAML" onPress={noop} last />
        </ScrollView>
      </KeyboardAvoidingView>
    </PhoneFrame>
  );
}

/** Stage A target: the session options sheet says where each value came from, quietly. */
function SessionProvenanceTarget({ scheme = 'light' }: { scheme?: DesignScheme }) {
  return (
    <PhoneFrame scheme={scheme}>
      <ScrollView style={styles.shell} contentContainerStyle={styles.content}>
        <Text accessibilityRole="header" style={styles.title}>
          Session options
        </Text>
        <Group label="This session">
          <Row title="Preset · copilot" description="From Studio Mac" />
          <Row title="Profile · Ponytail" description="From sample-site" />
          <Row title="Voice language · English (en)" description="From Global" />
          <Row title="Domains · development" description="This session" last />
        </Group>
        <NavRow title="Workspace defaults" value="sample-site on Studio Mac" onPress={noop} last />
      </ScrollView>
    </PhoneFrame>
  );
}
export const GlobalFormTargetLight = { render: () => <GlobalFormTarget /> };
export const GlobalFormTargetDark = { render: () => <GlobalFormTarget scheme="dark" /> };
export const GlobalFormDeliveryDeferred = { render: () => <GlobalFormTarget notice="deferred" /> };
export const GlobalFormConflict = { render: () => <GlobalFormTarget notice="conflict" /> };
export const SessionOptionsProvenance = { render: () => <SessionProvenanceTarget /> };
export const SessionOptionsProvenanceDark = { render: () => <SessionProvenanceTarget scheme="dark" /> };
export const meta = {
  title: 'Native/Design/Settings directory',
  tags: ['style-system', 'mockup', 'native'],
};
export default meta;
export const Playground = { render: () => <Directory /> };
export const SearchDefaults = { render: () => <Directory initialQuery="new session defaults" /> };
export const SearchPlugin = { render: () => <Directory initialQuery="image" /> };
export const NoMatches = { render: () => <Directory initialQuery="unicorn wallpaper" /> };
export const Dark = { render: () => <Directory scheme="dark" /> };
export const Offline = { render: () => <Directory context="offline" /> };
export const AllComputers = { render: () => <Directory context="all" /> };
export const AllComputersDark = { render: () => <Directory context="all" scheme="dark" /> };
export const GlobalNoticeTones = { render: () => <GlobalNoticeTonesTarget /> };
export const GlobalNoticeTonesDark = { render: () => <GlobalNoticeTonesTarget scheme="dark" /> };
export const PoCloud = { render: () => <Directory context="cloud" /> };
export const OfflineSearch = { render: () => <Directory context="offline" initialQuery="api key" /> };
export const WorkspaceDestination = {
  render: () => <Directory initialQuery="new session defaults" initialDestination="defaults" />,
};
export const AppearanceDestination = { render: () => <Directory initialDestination="appearance" /> };
export const ComputersDestination = { render: () => <Directory initialDestination="computers" /> };
