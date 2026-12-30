import { useT } from '@agimon-ai/po-core/native';
import {
  AlertIcon,
  BoxIcon,
  Button,
  CheckIcon,
  EmptyState,
  fontOf,
  InfoStrip,
  Input,
  Panel,
  SearchIcon,
  SegmentedControl,
  Spinner,
  StatusBadge,
} from '@agimon-ai/po-native-components';
import type { InstallDiagnostic } from '@agimon-ai/po-web-dashboard/core';
import { Pressable, ScrollView, Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { domainLabel, type PluginEntry, type PluginScope, PluginTile } from './pluginModel';
import { StateRow } from './SettingsFields';
import { Group, Row, SectionPage } from './SettingsScreen';

export const ALL_CATEGORIES = 'All';
export const EXTERNAL_CATEGORY = 'From Codex and Claude';

export interface PluginCatalogScreenProps {
  plugins: readonly PluginEntry[];
  categories: readonly string[];
  category: string;
  onCategoryChange: (category: string) => void;
  query: string;
  onQueryChange: (query: string) => void;
  scope: PluginScope;
  scopes: readonly PluginScope[];
  onScopeChange: (scope: PluginScope) => void;
  destination: string;
  status: 'loading' | 'ready' | 'error';
  error?: string;
  onRetry?: () => void;
  offline?: boolean;
  workspaceName?: string;
  justTurnedOn?: PluginEntry;
  onUndo?: () => void;
  onOpen: (plugin: PluginEntry, tab?: 'settings') => void;
  onInstall: (plugin: PluginEntry) => void;
  onTurnOn: (plugin: PluginEntry) => void;
  /** Plugins installed on this computer that could not load cleanly, such as two asking for one name. */
  diagnostics?: readonly InstallDiagnostic[];
}

const scopeKey = (scope: PluginScope) => `${scope.kind}:${scope.label}`;

/** The plugin catalog on the phone. Installs run on the selected computer, never on the phone. */
export function PluginCatalogScreen(props: PluginCatalogScreenProps) {
  const t = useT();
  const { plugins, status, scope } = props;
  return (
    <SectionPage
      lede={
        props.workspaceName
          ? t('native.pluginCatalog.workspaceSettings', 'Plugin preferences for {name}.', { name: props.workspaceName })
          : t(
              'native.pluginCatalog.lede',
              'Plugins give Po new things to do. Switch one on and new sessions start with it.',
            )
      }
    >
      <View style={styles.controls}>
        {props.scopes.length > 1 ? (
          <SegmentedControl
            accessibilityLabel={t('native.pluginCatalog.whereChangesApply', 'Where changes apply')}
            options={props.scopes.map((option) => ({
              value: scopeKey(option),
              label:
                option.kind === 'host'
                  ? t('native.pluginCatalog.scope.host', 'All of {label}', { label: option.label })
                  : t('native.pluginCatalog.scope.only', 'Only {label}', { label: option.label }),
            }))}
            value={scopeKey(scope)}
            onValueChange={(value) => {
              const next = props.scopes.find((option) => scopeKey(option) === value);
              if (next) props.onScopeChange(next);
            }}
          />
        ) : null}
        {props.workspaceName === undefined ? (
          <Text style={styles.hint}>
            {t('native.pluginCatalog.newPlugins', 'New plugins: {destination}', { destination: props.destination })}
          </Text>
        ) : null}
        <Input
          value={props.query}
          onChangeText={props.onQueryChange}
          placeholder={t('native.pluginCatalog.search', 'Search plugins')}
          accessibilityLabel={t('native.pluginCatalog.search', 'Search plugins')}
          returnKeyType="search"
        />
        <ScrollView horizontal showsHorizontalScrollIndicator={false} contentContainerStyle={styles.chips}>
          {[ALL_CATEGORIES, ...props.categories, ...(props.workspaceName === undefined ? [EXTERNAL_CATEGORY] : [])].map(
            (name) => (
              <Button
                key={name}
                size="sm"
                variant={name === props.category ? 'subtle' : 'ghost'}
                accessibilityState={{ selected: name === props.category }}
                onPress={() => props.onCategoryChange(name)}
              >
                {name === ALL_CATEGORIES
                  ? t('native.pluginCatalog.category.all', 'All')
                  : name === EXTERNAL_CATEGORY
                    ? t('native.pluginCatalog.category.external', 'From Codex and Claude')
                    : name}
              </Button>
            ),
          )}
        </ScrollView>
      </View>

      {props.offline ? (
        <InfoStrip
          message={t(
            'native.pluginCatalog.offline',
            "{host} isn't answering. You can look around; changes wait until it's back.",
            {
              host: scope.host,
            },
          )}
        />
      ) : null}
      {props.justTurnedOn ? (
        <Panel style={styles.done}>
          <CheckIcon size={16} color="green" />
          <Text style={styles.doneText}>
            {t('native.pluginCatalog.turnedOn', '{name} is on. New sessions start with it.', {
              name: props.justTurnedOn.name,
            })}
          </Text>
          <Button variant="ghost" size="sm" onPress={props.onUndo}>
            {t('native.pluginCatalog.undo', 'Undo')}
          </Button>
        </Panel>
      ) : null}

      {status === 'loading' ? (
        <Group label={t('native.pluginCatalog.plugins', 'Plugins')}>
          <StateRow
            title={t('native.pluginCatalog.loading', 'Loading plugins')}
            description={t('native.pluginCatalog.loadingDescription', 'Asking {host} what it has.', {
              host: scope.host,
            })}
          />
        </Group>
      ) : status === 'error' ? (
        <Group label={t('native.pluginCatalog.plugins', 'Plugins')}>
          <StateRow
            title={t('native.pluginCatalog.error.title', "The plugin list didn't load")}
            description={props.error ?? t('native.pluginCatalog.error.description', 'Po could not reach the computer.')}
            onRetry={props.onRetry}
          />
        </Group>
      ) : plugins.length === 0 ? (
        props.query ? (
          <EmptyState
            icon={<SearchIcon size={20} />}
            title={t('native.pluginCatalog.noMatch.title', 'No plugins match')}
            description={t(
              'native.pluginCatalog.noMatch.description',
              'Nothing matches "{query}". Try a shorter word.',
              { query: props.query },
            )}
            secondaryAction={{
              label: t('native.pluginCatalog.clearSearch', 'Clear search'),
              onAction: () => props.onQueryChange(''),
            }}
          />
        ) : props.category !== ALL_CATEGORIES ? (
          <EmptyState
            icon={<BoxIcon size={20} />}
            title={t('native.pluginCatalog.noCategory.title', 'No plugins in this category')}
            description={t('native.pluginCatalog.noCategory.description', 'Nothing in this category on {host} yet.', {
              host: scope.host,
            })}
            secondaryAction={{
              label: t('native.pluginCatalog.showAll', 'Show all'),
              onAction: () => props.onCategoryChange(ALL_CATEGORIES),
            }}
          />
        ) : (
          <EmptyState
            icon={<BoxIcon size={20} />}
            title={t('native.pluginCatalog.empty.title', 'No plugins yet')}
            description={t('native.pluginCatalog.empty.description', '{host} has no plugins to offer right now.', {
              host: scope.host,
            })}
          />
        )
      ) : (
        <Group
          label={t('native.pluginCatalog.plugins', 'Plugins')}
          hint={t('native.pluginCatalog.shown', '{count} shown', { count: String(plugins.length) })}
        >
          {plugins.map((plugin, index) => (
            <View key={plugin.id} style={index < plugins.length - 1 ? styles.divider : undefined}>
              <View style={styles.row}>
                <Pressable
                  accessibilityRole="button"
                  accessibilityLabel={`${plugin.name}. ${plugin.description}`}
                  onPress={() => props.onOpen(plugin)}
                  style={({ pressed }) => [styles.open, pressed && styles.pressed]}
                >
                  <PluginTile icon={plugin.icon} />
                  <View style={styles.rowText}>
                    <Text style={styles.rowTitle}>{plugin.name}</Text>
                    <Text style={styles.rowValue} numberOfLines={2}>
                      {plugin.description}
                    </Text>
                  </View>
                </Pressable>
                {props.workspaceName === undefined ? (
                  <RowState
                    plugin={plugin}
                    offline={props.offline}
                    onInstall={props.onInstall}
                    onTurnOn={props.onTurnOn}
                  />
                ) : null}
              </View>
              {!props.offline && plugin.attention ? (
                <Button
                  variant="ghost"
                  style={styles.attention}
                  accessibilityLabel={
                    plugin.attention === 1
                      ? t('native.pluginCatalog.attentionOne', '1 item needs attention in {name}', {
                          name: plugin.name,
                        })
                      : t('native.pluginCatalog.attentionMany', '{count} items need attention in {name}', {
                          count: plugin.attention,
                          name: plugin.name,
                        })
                  }
                  onPress={() => props.onOpen(plugin, 'settings')}
                >
                  <AlertIcon color="yellow" size={16} />
                  <Text style={styles.attentionText}>
                    {t('native.pluginCatalog.toCheck', '{count} to check', { count: plugin.attention })}
                  </Text>
                </Button>
              ) : null}
            </View>
          ))}
        </Group>
      )}
      {props.diagnostics?.length ? (
        <Group label={t('native.pluginCatalog.needsAttention', 'Needs attention')}>
          {props.diagnostics.map((diagnostic, index, all) => (
            <Row
              key={`${diagnostic.pluginId}:${diagnostic.kind}:${String(index)}`}
              title={`${diagnostic.pluginId} · ${diagnostic.kind}`}
              description={diagnostic.message}
              last={index === all.length - 1}
            />
          ))}
        </Group>
      ) : null}
    </SectionPage>
  );
}

function RowState({
  plugin,
  offline,
  onInstall,
  onTurnOn,
}: { plugin: PluginEntry; offline?: boolean } & Pick<PluginCatalogScreenProps, 'onInstall' | 'onTurnOn'>) {
  const t = useT();
  // A private plugin has no layer to install or put in a preset; the row only opens its screen.
  if (plugin.localPluginId !== undefined) return null;
  if (plugin.source !== 'po') {
    const off = plugin.domains !== 'everywhere' && !plugin.domains?.length;
    return <StatusBadge tone={off ? 'neutral' : 'ok'}>{domainLabel(plugin)}</StatusBadge>;
  }
  if (plugin.install === 'installing')
    return <Spinner label={t('native.pluginCatalog.installing', 'Installing {name}', { name: plugin.name })} />;
  if (plugin.install === 'failed')
    return <StatusBadge tone="error">{t('native.pluginCatalog.installFailed', "Couldn't install")}</StatusBadge>;
  if (plugin.install === 'available') {
    return (
      <Button size="sm" disabled={offline} onPress={() => onInstall(plugin)}>
        {t('native.pluginDetail.install', 'Install')}
      </Button>
    );
  }
  if (plugin.inPresets.length === 0) {
    return (
      <Button size="sm" disabled={offline} onPress={() => onTurnOn(plugin)}>
        {t('native.pluginDetail.turnOn', 'Turn on')}
      </Button>
    );
  }
  // "On" is kept for the default preset, which is what a new session loads; otherwise the card says where.
  // One string: the badge lays its children out in a row, which would space "In" away from the names.
  if (plugin.outsideDefault)
    return (
      <StatusBadge tone="neutral">
        {t('native.pluginCatalog.inPresets', 'In {presets}', { presets: plugin.inPresets.join(', ') })}
      </StatusBadge>
    );
  return <StatusBadge tone="ok">{t('native.pluginCatalog.on', 'On')}</StatusBadge>;
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  return {
    open: { flex: 1, flexDirection: 'row', minHeight: 44, alignItems: 'center', gap: theme.spacing(3) },
    attention: { alignSelf: 'flex-end', minHeight: 44, marginRight: theme.spacing(2) },
    attentionText: { fontFamily: sans, fontSize: theme.fontSize.sm, color: theme.colors.yellow },
    controls: { gap: theme.spacing(3) },
    hint: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeight.sm,
      color: theme.colors.dim,
      paddingHorizontal: theme.spacing(1),
    },
    chips: { gap: theme.spacing(1) },
    done: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(2),
      padding: theme.spacing(3),
      backgroundColor: theme.colors['tint-green'],
      borderColor: theme.colors['edge-green'],
    },
    doneText: { flex: 1, fontFamily: sans, fontSize: theme.fontSize.base, color: theme.colors.hi },
    row: {
      flexDirection: 'row',
      alignItems: 'center',
      gap: theme.spacing(3),
      paddingHorizontal: theme.spacing(4),
      paddingVertical: theme.spacing(3),
      minHeight: 44,
    },
    divider: { borderBottomWidth: StyleSheet.hairlineWidth, borderBottomColor: theme.colors['border-soft'] },
    pressed: { backgroundColor: theme.colors['border-soft'] },
    rowText: { flex: 1, minWidth: 0, gap: 2 },
    rowTitle: {
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeight.base,
      fontWeight: theme.fontWeight.medium,
      color: theme.colors.hi,
    },
    rowValue: {
      fontFamily: sans,
      fontSize: theme.fontSize.sm,
      lineHeight: theme.lineHeightRelaxed.sm,
      color: theme.colors.dim,
    },
  };
});
