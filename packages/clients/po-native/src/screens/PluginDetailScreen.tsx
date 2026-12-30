import { useT } from '@agimon-ai/po-core/native';
import {
  AlertIcon,
  Button,
  CheckIcon,
  fontOf,
  Spinner,
  StatusBadge,
  TabBadge,
  Tabs,
  TabsContent,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-native-components';
import type { ReactNode } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { domainLabel, type PluginEntry, type PluginScope, PluginTile, type PresetSummary } from './pluginModel';
import { SwitchRow } from './SettingsFields';
import { Group, Row, SectionPage } from './SettingsScreen';

export interface PluginDetailScreenProps {
  plugin: PluginEntry;
  scope: PluginScope;
  destination: string;
  presets: readonly PresetSummary[];
  version?: string;
  adds: readonly string[];
  installError?: string;
  clash?: { preset: string; installedVersion: string; wantedVersion: string };
  setupNeed?: string;
  setupDetail?: string;
  /** The plugin's own native settings, unchanged; absent when it has none for the phone. */
  settings?: ReactNode;
  settingsScope?: string;
  initialTab?: 'settings';
  settingsOnly?: boolean;
  offline?: boolean;
  onInstall: () => void;
  onTurnOn: () => void;
  onTurnOff: () => void;
  onChangeDestination: () => void;
  onSetUp: () => void;
  onRetrySetup: () => void;
  onTogglePreset: (preset: string, on: boolean) => void;
  onOpenPreset: (preset: string) => void;
  onManageDomains: () => void;
}

/** One plugin on the phone. The native stack header carries its name and the way back. */
export function PluginDetailScreen(props: PluginDetailScreenProps) {
  const t = useT();
  const { plugin } = props;
  const external = plugin.source !== 'po';
  // A local plugin has its settings pages and nothing else: no install, setup, presets or publisher.
  const local = plugin.localPluginId !== undefined;
  const installed = plugin.install === 'installed';
  const preferences =
    installed && props.settings ? (
      <Group label={t('native.pluginDetail.preferences', 'Preferences')} hint={props.settingsScope}>
        {props.settings}
      </Group>
    ) : null;
  const setup =
    installed && plugin.setup !== 'none' ? (
      <Group label={t('native.pluginDetail.setup', 'Setup')}>
        <Setup {...props} />
      </Group>
    ) : null;
  const about = (
    <Group label={t('native.pluginDetail.about', 'About')}>
      {props.adds.map((line) => (
        <Row key={line} title={line} />
      ))}
      <Row
        title={t('native.pluginDetail.publisher', 'Publisher')}
        description={plugin.publisher}
        last={!props.version}
      />
      {props.version ? (
        <Row title={t('native.pluginDetail.version', 'Version')} description={props.version} last />
      ) : null}
    </Group>
  );
  return (
    <SectionPage>
      <View style={styles.header}>
        <PluginTile icon={plugin.icon} large />
        <View style={styles.headerText}>
          <Text style={styles.title}>{plugin.name}</Text>
          <Text style={styles.meta}>
            {external
              ? t('native.pluginDetail.externalFrom', '{source} plugin from {publisher}', {
                  source:
                    plugin.source === 'claude'
                      ? 'Claude Code'
                      : plugin.source === 'codex'
                        ? 'Codex'
                        : t('native.pluginDetail.codexOrClaude', 'Codex or Claude Code'),
                  publisher: plugin.publisher,
                })
              : local
                ? plugin.category
                : t('native.pluginDetail.byPublisher', 'By {publisher} · {category}', {
                    publisher: plugin.publisher,
                    category: plugin.category,
                  })}
          </Text>
        </View>
      </View>
      <Text style={styles.lede}>{plugin.description}</Text>

      {local || props.settingsOnly ? null : (
        <Group
          label={
            external
              ? t('native.pluginDetail.whereItLoads', 'Where it loads')
              : t('native.pluginDetail.status', 'Status')
          }
        >
          {external ? (
            <Row
              title={domainLabel(plugin)}
              description={t(
                'native.pluginDetail.externalDomains',
                'Codex and Claude Code plugins load through domains rather than presets.',
              )}
              last
            >
              <Button size="sm" onPress={props.onManageDomains}>
                {t('native.pluginDetail.manage', 'Manage')}
              </Button>
            </Row>
          ) : (
            <Activation {...props} />
          )}
        </Group>
      )}

      {local || props.settingsOnly ? (
        preferences
      ) : external ? (
        about
      ) : (
        <Tabs defaultValue={props.initialTab ?? 'information'}>
          <TabsList>
            <TabsTrigger value="information">{t('native.pluginDetail.information', 'Information')}</TabsTrigger>
            <TabsTrigger value="settings">
              {t('native.pluginDetail.settings', 'Settings')}
              {plugin.attention ? <TabBadge>{String(plugin.attention)}</TabBadge> : null}
            </TabsTrigger>
            <TabsTrigger value="presets">{t('native.app.screen.presets', 'Presets')}</TabsTrigger>
          </TabsList>
          <TabsContent value="information">{about}</TabsContent>
          <TabsContent value="settings">
            {setup}
            {preferences}
            {!setup && !preferences ? (
              <Row title={t('native.pluginDetail.noSettings', 'This plugin has no settings here.')} last />
            ) : null}
          </TabsContent>
          <TabsContent value="presets">
            <Group
              label={t('native.pluginDetail.inPresets', 'In presets')}
              hint={
                installed
                  ? t('native.pluginDetail.presetsFor', 'Presets for {scope}.', { scope: props.scope.label })
                  : t('native.pluginDetail.installToAdd', 'Install the plugin to add it to a preset.')
              }
            >
              {props.presets.map((preset, index) => (
                <SwitchRow
                  key={preset.name}
                  title={preset.name}
                  badge={
                    preset.isDefault ? (
                      <StatusBadge tone="accent">{t('native.pluginDetail.yourDefault', 'Your default')}</StatusBadge>
                    ) : undefined
                  }
                  description={
                    preset.inherited
                      ? t(
                          'native.pluginDetail.presetInherited',
                          'From the computer: this workspace has no preset of its own.',
                        )
                      : preset.overridesHost
                        ? t('native.pluginDetail.presetOverrides', "This workspace's own version.")
                        : preset.description
                  }
                  value={plugin.inPresets.includes(preset.name)}
                  disabled={!installed || props.offline === true}
                  onValueChange={(on) => props.onTogglePreset(preset.name, on)}
                  last={index === props.presets.length - 1}
                />
              ))}
            </Group>
          </TabsContent>
        </Tabs>
      )}
    </SectionPage>
  );
}

function Activation({
  plugin,
  scope,
  destination,
  installError,
  clash,
  offline,
  onInstall,
  onTurnOn,
  onTurnOff,
  onChangeDestination,
  onOpenPreset,
}: PluginDetailScreenProps) {
  const t = useT();
  if (clash) {
    return (
      <Row
        leading={<AlertIcon size={18} color="yellow" />}
        title={t('native.pluginDetail.clash.title', "{name} can't join here yet", { name: plugin.name })}
        description={t(
          'native.pluginDetail.clash.description',
          'Your {preset} preset uses version {installed} and this is {wanted}. Po keeps one version per computer.',
          { preset: clash.preset, installed: clash.installedVersion, wanted: clash.wantedVersion },
        )}
        last
      >
        <Button size="sm" onPress={() => onOpenPreset(clash.preset)}>
          {t('native.common.open', 'Open')}
        </Button>
      </Row>
    );
  }
  if (plugin.install === 'installing') {
    return (
      <Row
        leading={<Spinner color="green" />}
        title={t('native.pluginDetail.installingOn', 'Installing on {host}', { host: scope.host })}
        description={t(
          'native.pluginDetail.installingNote',
          "You can leave this screen. Po turns it on when it's ready.",
        )}
        last
      />
    );
  }
  if (plugin.install === 'failed') {
    return (
      <Row
        leading={<AlertIcon size={18} color="red" />}
        title={t('native.pluginDetail.failed.title', "{name} didn't install", { name: plugin.name })}
        description={t('native.pluginDetail.failed.description', '{error} Your presets are as they were.', {
          error: installError ?? t('native.pluginDetail.failed.default', 'The download stopped part way.'),
        })}
        last
      >
        <Button variant="primary" size="sm" disabled={offline} onPress={onInstall}>
          {t('native.common.tryAgain', 'Try again')}
        </Button>
      </Row>
    );
  }
  if (plugin.install === 'available') {
    return (
      <Row
        title={t('native.pluginDetail.installOn', 'Install on {host}', { host: scope.host })}
        description={t(
          'native.pluginDetail.installDescription',
          'From {publisher}, in the Po catalog. Then {destination}.',
          {
            publisher: plugin.publisher,
            destination: `${destination.charAt(0).toLowerCase()}${destination.slice(1)}`,
          },
        )}
        last
      >
        <Button variant="primary" size="sm" disabled={offline} onPress={onInstall}>
          {t('native.pluginDetail.install', 'Install')}
        </Button>
      </Row>
    );
  }
  if (plugin.inPresets.length === 0) {
    return (
      <>
        <Row title={t('native.plugins.domain.off', 'Off')} description={destination}>
          <Button variant="primary" size="sm" disabled={offline} onPress={onTurnOn}>
            {t('native.pluginDetail.turnOn', 'Turn on')}
          </Button>
        </Row>
        <Row title={t('native.pluginDetail.changeWhere', 'Change where it joins')} last>
          <Button variant="ghost" size="sm" onPress={onChangeDestination}>
            {t('native.pluginDetail.change', 'Change')}
          </Button>
        </Row>
      </>
    );
  }
  return (
    <Row
      leading={<CheckIcon size={18} color="green" />}
      title={t('native.pluginDetail.onIn', 'On in {presets}', { presets: plugin.inPresets.join(', ') })}
      description={t('native.pluginDetail.onDescription', 'New sessions with that preset start with it.')}
      last
    >
      <Button size="sm" disabled={offline} onPress={onTurnOff}>
        {t('native.pluginDetail.turnOff', 'Turn off')}
      </Button>
    </Row>
  );
}

function Setup({ plugin, setupNeed, setupDetail, offline, onSetUp, onRetrySetup }: PluginDetailScreenProps) {
  const t = useT();
  const title = setupNeed ?? t('native.pluginDetail.setup', 'Setup');
  switch (plugin.setup) {
    case 'checking':
      return (
        <Row
          leading={<Spinner />}
          title={title}
          description={t('native.pluginDetail.setupChecking', 'Checking what it needs.')}
          last
        />
      );
    case 'needs-setup':
      return (
        <Row
          title={title}
          description={t(
            'native.pluginDetail.setupNeeded',
            "{name} needs this to work. Set it up whenever you're ready.",
            { name: plugin.name },
          )}
          last
        >
          <Button variant="secondary" size="sm" disabled={offline} onPress={onSetUp}>
            {t('native.pluginDetail.setUp', 'Set up')}
          </Button>
        </Row>
      );
    case 'ready':
      return (
        <Row
          title={title}
          description={setupDetail ?? t('native.pluginDetail.setupReady', 'Everything it needs is in place.')}
          last
        >
          <StatusBadge tone="ok">{t('native.pluginDetail.ready', 'Ready')}</StatusBadge>
        </Row>
      );
    case 'failed':
      return (
        <Row
          title={title}
          description={t('native.pluginDetail.setupFailed', "Po couldn't check the setup. {detail}", {
            detail: setupDetail ?? '',
          }).trim()}
          last
        >
          <Button size="sm" onPress={onRetrySetup}>
            {t('native.pluginDetail.checkAgain', 'Check again')}
          </Button>
        </Row>
      );
    default:
      return (
        <Row
          title={title}
          description={
            setupDetail ??
            t('native.pluginDetail.setupWeb', 'This plugin sets up on the web. Open Po in a browser to finish.')
          }
          last
        />
      );
  }
}

const styles = StyleSheet.create((theme) => {
  const sans = fontOf(theme.fontFamily.sans);
  return {
    header: { flexDirection: 'row', alignItems: 'center', gap: theme.spacing(3), paddingHorizontal: theme.spacing(1) },
    headerText: { flex: 1, minWidth: 0, gap: 2 },
    title: {
      fontFamily: sans,
      fontSize: theme.fontSize['2xl'],
      lineHeight: theme.lineHeight['2xl'],
      fontWeight: theme.fontWeight.semibold,
      color: theme.colors.hi,
    },
    meta: { fontFamily: sans, fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm, color: theme.colors.dim },
    lede: {
      fontFamily: sans,
      fontSize: theme.fontSize.base,
      lineHeight: theme.lineHeightRelaxed.base,
      color: theme.colors.text,
      paddingHorizontal: theme.spacing(1),
      marginTop: -theme.spacing(3),
    },
  };
});
