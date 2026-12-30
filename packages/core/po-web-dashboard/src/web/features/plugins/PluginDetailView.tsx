import { useT } from '@agimon-ai/po-core/web';
import {
  AlertIcon,
  Button,
  Switch,
  SettingsCard,
  SettingsNote,
  SettingsPage,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsSection,
  SettingsSectionHeader,
  SettingsSectionTitle,
  Spinner,
  StatusBadge,
  Tabs,
  TabsContent,
} from '@agimon-ai/po-web-components';
import { useEffect, useRef, useState, type ReactNode } from 'react';

import type { PluginDiagnostic, PluginEntry, PluginScope, PresetSummary } from '../../../types/plugins';
import { formatCategoryLabel } from '../../lib/catalogEntries';
import { PluginExample } from './PluginExample';
import { PluginHeader, PluginTabs } from './PluginShell';

/** Po refuses to mix two versions of one plugin across presets; this names the preset holding the other one. */
export interface VersionClash {
  preset: string;
  installedVersion: string;
  wantedVersion: string;
}

export type PluginDetailTab = 'information' | 'technical' | 'settings';

export interface PluginDetailViewProps {
  plugin: PluginEntry;
  focusPresets?: boolean;
  backLabel?: string;
  tab?: PluginDetailTab;
  onTabChange?: (tab: PluginDetailTab) => void;
  scopeSwitch?: ReactNode;
  scope: PluginScope;
  /** "Joins Everyday (host default)" or "Joins Writing (this workspace)". */
  destination: string;
  /** Presets in the current scope, for Technical membership switches. */
  presets: readonly PresetSummary[];
  version?: string;
  /** Plain-language list of what the plugin adds. */
  adds: readonly string[];
  /** Runtime diagnostics matched to this plugin, shown when non-empty. */
  diagnostics?: readonly PluginDiagnostic[];
  packages: readonly string[];
  installError?: string;
  clash?: VersionClash;
  /** What the setup needs, in the plugin's words: "A ChatGPT sign-in for Po features". */
  setupNeed?: string;
  setupDetail?: string;
  /** The plugin's own settings sections, rendered unchanged by the host. */
  settings?: ReactNode;
  sectionCount?: number;
  pending?: boolean;
  offline?: boolean;
  onBack: () => void;
  onInstall: () => void;
  onTurnOn: () => void;
  onTurnOff: () => void;
  onChangeDestination: () => void;
  onSetUp: () => void;
  onRetrySetup: () => void;
  onTogglePreset: (preset: string, on: boolean) => void;
  onOpenPreset: (preset: string) => void;
}

/** One Po plugin's page: what it does, turning it on, its setup, its settings and the presets it is in. */
export function PluginDetailView(props: PluginDetailViewProps) {
  const t = useT();
  const { plugin } = props;
  const local = plugin.localPluginId !== undefined;
  const [localTab, setLocalTab] = useState<PluginDetailTab>('information');
  const activeTab = props.tab ?? localTab;
  const handleTabChange = (next: PluginDetailTab) => {
    if (props.tab === undefined) setLocalTab(next);
    props.onTabChange?.(next);
  };
  const formattedCategory = formatCategoryLabel(plugin.category);
  const hasSettingsContent = plugin.install === 'installed' && (plugin.setup !== 'none' || Boolean(props.settings));
  const settings = (
    <div id="settings" className="flex flex-col gap-6">
      {plugin.setup !== 'none' && plugin.install === 'installed' ? <Setup {...props} /> : null}
      {props.settings && plugin.install === 'installed' ? (
        local ? (
          props.settings
        ) : (
          <SettingsSection>
            <SettingsSectionHeader>
              <SettingsSectionTitle>{t('webDashboard.plugins.detail.preferences', 'Preferences')}</SettingsSectionTitle>
            </SettingsSectionHeader>
            {props.settings}
          </SettingsSection>
        )
      ) : null}
    </div>
  );
  const attention = plugin.attention ?? 0;
  return (
    <SettingsPage className="@container w-full gap-6 pb-6 text-base text-po-hi">
      <PluginHeader
        plugin={plugin}
        onBack={props.onBack}
        backLabel={props.backLabel}
        scopeSwitch={
          props.scopeSwitch ?? (
            <SettingsNote>
              {t('webDashboard.plugins.scope.viewing', 'Viewing')} {props.scope.label}
            </SettingsNote>
          )
        }
        status={<HeaderStatus {...props} />}
        source={[plugin.publisher, formattedCategory].filter(Boolean).join(' · ')}
      />
      <div className="mx-auto flex w-full max-w-5xl flex-col gap-6 px-4 wrap-anywhere sm:px-10">
        {props.offline ? (
          <SettingsNote role="status" className="rounded-md border border-po-border bg-po-panel px-4 py-3">
            {t(
              'webDashboard.plugins.offline',
              "{host} isn't answering right now. You can look around; installs and changes will work again once it's back.",
              { host: props.scope.host },
            )}
          </SettingsNote>
        ) : null}

        {props.pending && <p role="status">{t('webDashboard.plugins.detail.saving', 'Saving changes…')}</p>}
        {!local && <Activation {...props} offline={Boolean(props.offline || props.pending)} />}
        <Tabs
          value={activeTab}
          activationMode="manual"
          onValueChange={(tab) => handleTabChange(tab as PluginDetailTab)}
          className="flex flex-col gap-6"
        >
          <PluginTabs
            attention={
              attention > 0 ? (
                <>
                  <span className="inline-flex items-center gap-1 text-po-yellow" aria-hidden>
                    <AlertIcon className="size-3.5" />
                    {attention}
                  </span>
                  <span className="sr-only">
                    {t('webDashboard.plugins.attention.count', '{count} to check', { count: attention })}
                  </span>
                </>
              ) : null
            }
          />
          {attention > 0 && activeTab !== 'settings' ? (
            <AttentionBanner {...props} attention={attention} onOpenSettings={() => handleTabChange('settings')} />
          ) : null}
          <TabsContent value="information">
            <Information {...props} open={() => handleTabChange('settings')} />
          </TabsContent>
          <TabsContent value="settings" forceMount hidden={activeTab !== 'settings'}>
            {settings}
            {activeTab === 'settings' && <Diagnostics {...props} />}
            {!hasSettingsContent && !props.diagnostics?.length ? (
              <SettingsNote>
                {t('webDashboard.plugins.detail.noSettings', 'This plugin has no settings here.')}
              </SettingsNote>
            ) : null}
          </TabsContent>
          <TabsContent value="technical">
            <Technical {...props} offline={Boolean(props.offline || props.pending || props.clash)} />
          </TabsContent>
        </Tabs>
      </div>
    </SettingsPage>
  );
}

function HeaderStatus({ plugin, scope, offline, pending, clash, onInstall, onTurnOn }: PluginDetailViewProps) {
  const t = useT();
  if (plugin.localPluginId !== undefined)
    return <StatusBadge>{t('webDashboard.plugins.state.installed', 'Installed')}</StatusBadge>;
  if (plugin.install === 'installing')
    return (
      <StatusBadge tone="running">
        {plugin.finishing
          ? t('webDashboard.plugins.state.turningOn', 'Turning on')
          : t('webDashboard.plugins.state.installing', 'Installing')}
      </StatusBadge>
    );
  if (plugin.install === 'failed')
    return <StatusBadge tone="error">{t('webDashboard.plugins.state.installFailed', "Couldn't install")}</StatusBadge>;
  const available = plugin.install === 'available';
  if (available || !plugin.inPresets.length)
    return (
      <>
        {!clash && (
          <Button variant="primary" disabled={offline || pending} onClick={available ? onInstall : onTurnOn}>
            {available ? t('webDashboard.plugins.install', 'Install') : t('webDashboard.plugins.turnOn', 'Turn on')}
          </Button>
        )}
        <p className="text-po-dim">
          {available
            ? t('webDashboard.plugins.state.available', 'Available')
            : scope.kind === 'host'
              ? t('webDashboard.plugins.detail.offComputer', 'Off on this computer')
              : t('webDashboard.plugins.detail.offSpace', 'Off in {space}', { space: scope.label })}
        </p>
      </>
    );
  return (
    <p className="text-po-green">
      {t('webDashboard.plugins.detail.onIn', 'On in {presets}', { presets: plugin.inPresets.join(', ') })}
    </p>
  );
}

function AttentionBanner({
  plugin,
  attention,
  setupNeed,
  setupDetail,
  offline,
  onSetUp,
  onRetrySetup,
  onOpenSettings,
}: PluginDetailViewProps & { attention: number; onOpenSettings: () => void }) {
  const t = useT();
  const onlyNeedsSetup = plugin.install === 'installed' && plugin.setup === 'needs-setup' && attention === 1;
  const onlySetupFailed = plugin.install === 'installed' && plugin.setup === 'failed' && attention === 1;
  const title = onlyNeedsSetup
    ? (setupNeed ?? t('webDashboard.plugins.detail.setupRequired', 'Setup required'))
    : onlySetupFailed
      ? t('webDashboard.plugins.detail.setupFailedTitle', "Setup check didn't finish")
      : attention === 1
        ? t('webDashboard.plugins.detail.attentionOne', '1 item needs attention')
        : t('webDashboard.plugins.detail.attentionMany', '{count} items need attention', { count: attention });
  const description = onlyNeedsSetup
    ? (setupDetail ??
      t('webDashboard.plugins.detail.setupNeeded', "{name} needs this to work. Set it up whenever you're ready.", {
        name: plugin.name,
      }))
    : onlySetupFailed
      ? `${t('webDashboard.plugins.detail.setupFailed', "Po couldn't check the setup.")} ${setupDetail ?? ''}`.trim()
      : t('webDashboard.plugins.detail.attentionDescription', 'Open Settings to finish setup or sign in for {name}.', {
          name: plugin.name,
        });
  return (
    <SettingsCard className="border-po-edge-yellow bg-po-tint-yellow">
      <SettingsRow>
        <AlertIcon aria-hidden className="h-4 w-4 shrink-0 text-po-yellow" />
        <SettingsRowText>
          <SettingsRowTitle className="first-letter:normal-case">{title}</SettingsRowTitle>
          <SettingsRowDescription>{description}</SettingsRowDescription>
        </SettingsRowText>
        {onlyNeedsSetup ? (
          <Button className="min-h-11" variant="primary" disabled={offline} onClick={onSetUp}>
            {t('webDashboard.plugins.detail.setUp', 'Set up')}
          </Button>
        ) : onlySetupFailed ? (
          <Button className="min-h-11" variant="primary" disabled={offline} onClick={onRetrySetup}>
            {t('webDashboard.plugins.detail.checkAgain', 'Check again')}
          </Button>
        ) : (
          <Button variant="primary" onClick={onOpenSettings}>
            {t('webDashboard.plugins.detail.openSettings', 'Open settings')}
          </Button>
        )}
      </SettingsRow>
    </SettingsCard>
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
  onChangeDestination,
  onOpenPreset,
}: PluginDetailViewProps) {
  const t = useT();
  if (clash) {
    return (
      <SettingsCard className="border-po-edge-yellow">
        <SettingsRow>
          <AlertIcon aria-hidden className="h-4 w-4 shrink-0 text-po-yellow" />
          <SettingsRowText>
            <SettingsRowTitle className="first-letter:normal-case">
              {t('webDashboard.plugins.detail.clashTitle', "{name} can't join here yet", { name: plugin.name })}
            </SettingsRowTitle>
            <SettingsRowDescription>
              {t(
                'webDashboard.plugins.detail.clashBody',
                "Your {preset} preset uses version {installed} and this is {wanted}. Po keeps one version per computer so sessions don't disagree. Remove it from {preset} first, or keep using {installed}.",
                { preset: clash.preset, installed: clash.installedVersion, wanted: clash.wantedVersion },
              )}
            </SettingsRowDescription>
          </SettingsRowText>
          <Button onClick={() => onOpenPreset(clash.preset)}>
            {t('webDashboard.plugins.detail.openPreset', 'Open {preset}', { preset: clash.preset })}
          </Button>
        </SettingsRow>
      </SettingsCard>
    );
  }
  if (plugin.install === 'installing') {
    return (
      <SettingsCard>
        <SettingsRow>
          <Spinner
            label={t('webDashboard.plugins.state.installingName', 'Installing {name}', { name: plugin.name })}
            className="h-4 w-4 text-po-green"
          />
          <SettingsRowText>
            <SettingsRowTitle>
              {plugin.finishing
                ? t('webDashboard.plugins.detail.turningOnHost', 'Turning on {name} on {host}', {
                    name: plugin.name,
                    host: scope.host,
                  })
                : t('webDashboard.plugins.detail.installingHost', 'Installing on {host}', { host: scope.host })}
            </SettingsRowTitle>
            <SettingsRowDescription>
              {t(
                'webDashboard.plugins.detail.installingNote',
                "You can leave this page. Po keeps going and turns it on when it's ready.",
              )}
            </SettingsRowDescription>
          </SettingsRowText>
        </SettingsRow>
      </SettingsCard>
    );
  }
  if (plugin.install === 'failed') {
    return (
      <SettingsCard className="border-po-edge-red">
        <SettingsRow>
          <AlertIcon aria-hidden className="h-4 w-4 shrink-0 text-po-red" />
          <SettingsRowText>
            <SettingsRowTitle className="first-letter:normal-case">
              {t('webDashboard.plugins.detail.installFailed', "{name} didn't install", { name: plugin.name })}
            </SettingsRowTitle>
            <SettingsRowDescription>
              {installError ?? t('webDashboard.plugins.detail.downloadStopped', 'The download stopped part way.')}{' '}
              {t(
                'webDashboard.plugins.detail.nothingElseChanged',
                'Nothing else changed: your presets are as they were.',
              )}
            </SettingsRowDescription>
          </SettingsRowText>
          <Button className="min-h-11" variant="primary" disabled={offline} onClick={onInstall}>
            {t('webDashboard.common.tryAgain', 'Try again')}
          </Button>
        </SettingsRow>
      </SettingsCard>
    );
  }
  if (plugin.install === 'installed' && plugin.inPresets.length) return null;
  return (
    <DetailRow
      name={destination}
      description={
        plugin.install === 'available'
          ? t('webDashboard.plugins.detail.installTarget', 'Installs on {host} for new sessions.', { host: scope.host })
          : t('webDashboard.plugins.detail.defaultTarget', 'Applies to new sessions using your default preset.')
      }
    >
      <Button variant="outline" disabled={offline} onClick={onChangeDestination}>
        {t('webDashboard.common.change', 'Change')}
      </Button>
    </DetailRow>
  );
}

function DetailRow({ name, description, children }: { name: ReactNode; description: ReactNode; children?: ReactNode }) {
  return (
    <div className="flex min-h-14 items-center justify-between gap-3 border-b border-po-border-soft py-3">
      <div className="min-w-0 wrap-anywhere">
        <div className="font-semibold text-po-hi">{name}</div>
        <p className="text-sm text-po-dim">{description}</p>
      </div>
      {children}
    </div>
  );
}

function Setup({ plugin, setupNeed, setupDetail, offline, onSetUp, onRetrySetup }: PluginDetailViewProps) {
  const t = useT();
  const row = (() => {
    switch (plugin.setup) {
      case 'checking':
        return {
          status: (
            <span className="inline-flex items-center gap-2 text-sm text-po-dim">
              <Spinner /> {t('webDashboard.plugins.onboarding.pill.checking', 'Checking')}
            </span>
          ),
          text: t('webDashboard.plugins.detail.setupChecking', 'Po is checking what this plugin needs.'),
        };
      case 'needs-setup':
        return {
          status: (
            <Button variant="outline" disabled={offline} onClick={onSetUp}>
              {t('webDashboard.plugins.detail.setUp', 'Set up')}
            </Button>
          ),
          text:
            setupDetail ??
            t(
              'webDashboard.plugins.detail.setupNeeded',
              "{name} needs this to work. Set it up whenever you're ready.",
              {
                name: plugin.name,
              },
            ),
        };
      case 'ready':
        return {
          status: <span className="text-po-green">{t('webDashboard.plugins.onboarding.pill.ready', 'Ready')}</span>,
          text: setupDetail ?? t('webDashboard.plugins.detail.setupReady', 'Everything it needs is in place.'),
        };
      case 'failed':
        return {
          status: (
            <Button className="min-h-11" disabled={offline} onClick={onRetrySetup}>
              {t('webDashboard.plugins.detail.checkAgain', 'Check again')}
            </Button>
          ),
          text: `${t('webDashboard.plugins.detail.setupFailed', "Po couldn't check the setup.")} ${setupDetail ?? ''}`.trim(),
        };
      default:
        return {
          status: <StatusBadge>{t('webDashboard.plugins.detail.notHere', 'Not here')}</StatusBadge>,
          text:
            setupDetail ??
            t(
              'webDashboard.plugins.detail.setupWeb',
              'This plugin sets up on the web. Open Po in a browser to finish.',
            ),
        };
    }
  })();
  return (
    <DetailRow
      name={setupNeed ?? t('webDashboard.plugins.detail.setupRequirement', 'Plugin setup')}
      description={row.text}
    >
      {row.status}
    </DetailRow>
  );
}

function InPresets({
  plugin,
  scope,
  presets,
  offline,
  onTogglePreset,
  onTurnOff,
  focusPresets,
}: PluginDetailViewProps) {
  const t = useT();
  const installed = plugin.install === 'installed';
  const heading = useRef<HTMLHeadingElement>(null);
  useEffect(() => {
    if (focusPresets) heading.current?.focus();
  }, [focusPresets]);
  return (
    <section>
      <h2 id="presets" ref={heading} tabIndex={-1} className="text-xl font-semibold">
        {t('webDashboard.plugins.presets', 'Presets')}
      </h2>
      <p className="text-po-dim">
        {t('webDashboard.plugins.detail.newSessions', 'Changes apply to new sessions in {space}.', {
          space: scope.label,
        })}
      </p>
      {presets.map((preset) => (
        <DetailRow
          key={preset.name}
          name={preset.name}
          description={
            preset.inherited
              ? t(
                  'webDashboard.plugins.detail.workspaceCopy',
                  'Inherited from User. Editing creates a workspace copy that stops following User changes.',
                )
              : preset.overridesHost
                ? t('webDashboard.plugins.detail.workspaceOverride', 'Workspace override')
                : preset.description
          }
        >
          <Switch
            aria-label={preset.name}
            checked={plugin.inPresets.includes(preset.name)}
            disabled={!installed || offline}
            onCheckedChange={(checked) => onTogglePreset(preset.name, checked === true)}
          />
        </DetailRow>
      ))}
      {!installed && (
        <SettingsNote>
          {t('webDashboard.plugins.detail.installToAdd', 'Install the plugin to add it to a preset.')}
        </SettingsNote>
      )}
      {installed && plugin.inPresets.length > 1 && (
        <Button variant="outline" disabled={offline} onClick={onTurnOff}>
          {t('webDashboard.plugins.detail.offAll', 'Turn off in all presets')}
        </Button>
      )}
    </section>
  );
}

function Contributions({ title, entries }: { title: string; entries: PluginEntry['tools'] | PluginEntry['skills'] }) {
  const t = useT();
  const missing = t('webDashboard.plugins.detail.notReported', 'Not reported');
  return (
    <section className="min-w-0 wrap-anywhere">
      <h2 className="text-xl font-semibold">{title}</h2>
      {!entries?.length ? (
        <SettingsNote>
          {entries ? t('webDashboard.plugins.detail.noneDeclared', 'None declared') : missing}
        </SettingsNote>
      ) : (
        <ul className="divide-y divide-po-border-soft">
          {entries.map((entry) => {
            const operations = 'operations' in entry ? entry.operations : undefined;
            const namespace = 'kind' in entry && entry.kind === 'namespace';
            return (
              <li key={[entry.packageName, namespace, entry.name].join(':')} className="py-3">
                <h3 className="font-semibold text-po-hi">
                  {entry.name}
                  {namespace ? '.*' : ''}
                </h3>
                <p className="text-sm text-po-dim">{entry.description || missing}</p>
                {operations?.length ? (
                  <details className="mt-2 text-sm">
                    <summary className="cursor-pointer text-po-hi">
                      {t('webDashboard.plugins.detail.operations', 'Operations ({count})', {
                        count: operations.length,
                      })}
                    </summary>
                    <dl className="mt-2 border-s border-po-border pl-3">
                      {operations.map((op) => (
                        <div key={op.name} className="py-1">
                          <dt className="font-semibold">
                            {entry.name}.{op.name}
                          </dt>
                          <dd className="text-po-dim">{op.description}</dd>
                        </div>
                      ))}
                    </dl>
                  </details>
                ) : null}
              </li>
            );
          })}
        </ul>
      )}
    </section>
  );
}

function Technical(props: PluginDetailViewProps) {
  const t = useT();
  const { plugin, packages } = props;
  const missing = t('webDashboard.plugins.detail.notReported', 'Not reported');
  return (
    <div className="space-y-6">
      <Contributions title={t('webDashboard.plugins.detail.tools', 'Tools')} entries={plugin.tools} />
      <Contributions title={t('webDashboard.plugins.detail.skills', 'Skills')} entries={plugin.skills} />
      {!plugin.localPluginId && <InPresets {...props} />}
      <DetailRow
        name={t('webDashboard.plugins.detail.package', 'Package')}
        description={packages.join(', ') || missing}
      />
    </div>
  );
}

function About({ plugin, version }: PluginDetailViewProps) {
  const t = useT();
  return (
    <dl className="grid grid-cols-2 gap-4 sm:grid-cols-4">
      {[
        [t('webDashboard.plugins.detail.developer', 'Developer'), plugin.developer],
        [t('webDashboard.plugins.detail.publisher', 'Publisher'), plugin.publisher],
        [t('webDashboard.plugins.detail.category', 'Category'), formatCategoryLabel(plugin.category)],
        [t('webDashboard.plugins.detail.offeredVersion', 'Offered version'), plugin.offeredVersion ?? version],
      ].map(([name, value]) => (
        <div key={name}>
          <dt className="text-sm text-po-dim">{name}</dt>
          <dd>{value || t('webDashboard.plugins.detail.notReported', 'Not reported')}</dd>
        </div>
      ))}
    </dl>
  );
}
function Diagnostics({ diagnostics = [] }: PluginDetailViewProps) {
  const t = useT();
  return (
    <>
      {' '}
      {diagnostics.length > 0 ? (
        <SettingsSection>
          <SettingsSectionHeader>
            <SettingsSectionTitle>{t('webDashboard.plugins.detail.diagnostics', 'Diagnostics')}</SettingsSectionTitle>
          </SettingsSectionHeader>
          <SettingsCard className="border-po-edge-yellow">
            <ul className="flex flex-col divide-y divide-po-border-soft">
              {diagnostics.map((diagnostic) => (
                <SettingsRow asChild key={`${diagnostic.kind}:${diagnostic.pluginId}:${diagnostic.message}`}>
                  <li>
                    <AlertIcon aria-hidden className="h-4 w-4 shrink-0 text-po-yellow" />
                    <SettingsRowText>
                      <SettingsRowTitle className="first-letter:normal-case">{diagnostic.message}</SettingsRowTitle>
                      <SettingsRowDescription className="font-mono text-xs">{diagnostic.kind}</SettingsRowDescription>
                    </SettingsRowText>
                  </li>
                </SettingsRow>
              ))}
            </ul>
          </SettingsCard>
        </SettingsSection>
      ) : null}
    </>
  );
}
function Information({ open, ...props }: PluginDetailViewProps & { open: () => void }) {
  const t = useT();
  const { plugin, adds, settings, diagnostics, sectionCount } = props;
  const fallback = (
    <div className="space-y-3">
      {plugin.requirements?.length ? <p>{plugin.requirements.join(' ')}</p> : null}
      {adds.length > 0 ? (
        <h2 className="text-lg font-semibold text-po-hi">
          {plugin.localPluginId
            ? t('webDashboard.plugins.detail.adds', 'What this plugin adds')
            : t('webDashboard.plugins.detail.whatItAdds', 'What it adds')}
        </h2>
      ) : null}
      {settings || adds.length > 0 ? (
        <SettingsCard>
          <SettingsRow>
            <SettingsRowText>
              {adds.map((line) => (
                <SettingsRowTitle className="first-letter:normal-case" key={line}>
                  {line}
                </SettingsRowTitle>
              ))}
              {settings ? (
                <SettingsRowDescription>
                  {t('webDashboard.plugins.detail.sections', 'Settings sections: {count}', {
                    count: sectionCount ?? 1,
                  })}
                </SettingsRowDescription>
              ) : null}
            </SettingsRowText>
            {settings ? (
              <Button className="min-h-11" onClick={open}>
                {t('webDashboard.plugins.detail.openSettings', 'Open settings')}
              </Button>
            ) : null}
          </SettingsRow>
        </SettingsCard>
      ) : null}
      {!settings && plugin.localPluginId ? (
        <SettingsNote>{t('webDashboard.plugins.detail.noSettings', 'This plugin has no settings here.')}</SettingsNote>
      ) : null}{' '}
    </div>
  );
  return (
    <div className="space-y-6">
      <PluginExample plugin={plugin} fallback={fallback} />
      {diagnostics?.length ? (
        <Button className="min-h-11" onClick={open}>
          {t('webDashboard.plugins.detail.viewDiagnostics', 'View diagnostics')}
        </Button>
      ) : null}
      <About {...props} />
    </div>
  );
}
