import { useT } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  KebabIcon,
  SettingsCard,
  SettingsDescription,
  SettingsHeader,
  SettingsPage,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
  SettingsTitle,
  Skeleton,
} from '@agimon-ai/po-web-components';
import { useEffect } from 'react';

import type { SettingsPreset, SettingsPresetsView } from '../../../types/settings';
import { readPresetSettings, writePresetSettings } from '../../lib/settingsApi';
import { useDashboardState } from '../../stores/dashboardStateStore';

type Translate = ReturnType<typeof useT>;

function layerCount(t: Translate, count: number): string {
  return count === 1
    ? t('webDashboard.settings.presets.count.layerOne', '{count} layer', { count })
    : t('webDashboard.settings.presets.count.layerMany', '{count} layers', { count });
}

function pluginCount(t: Translate, count: number): string {
  return count === 1
    ? t('webDashboard.settings.presets.count.pluginOne', '{count} Po plugin', { count })
    : t('webDashboard.settings.presets.count.pluginMany', '{count} Po plugins', { count });
}

function presetCount(t: Translate, count: number): string {
  return count === 1
    ? t('webDashboard.settings.presets.count.presetOne', '{count} preset', { count })
    : t('webDashboard.settings.presets.count.presetMany', '{count} presets', { count });
}

function summary(t: Translate, preset: SettingsPreset, alwaysIncluded: number): string {
  if (preset.layers.length === 0)
    return t('webDashboard.settings.presets.summary.empty', 'Only the {count} Po plugins every preset includes', {
      count: alwaysIncluded,
    });
  const packages = preset.layers.reduce((sum, layer) => sum + layer.packages.length, 0);
  return t(
    'webDashboard.settings.presets.summary.layers',
    '{layers}, {plugins} on top of the {count} always included',
    {
      layers: layerCount(t, preset.layers.length),
      plugins: pluginCount(t, packages),
      count: alwaysIncluded,
    },
  );
}

/**
 * The presets part of Settings > Extensions: your presets from `~/.po/presets.yaml`, what each one
 * loads, and the default new sessions start with. A repository may pick its own in Workspaces > defaults.
 * `embedded` drops the page heading for a host page that has its own, and says what a preset is
 * under the Presets section heading instead.
 */
export function PresetSettings({
  isSignedInWorkerOrigin = false,
  embedded = false,
}: { isSignedInWorkerOrigin?: boolean; embedded?: boolean } = {}) {
  const t = useT();
  const [view, setView, viewState] = useDashboardState<SettingsPresetsView | undefined>('presets/view', undefined);
  const [selected, setSelected] = useDashboardState<string | undefined>('presets/selected', undefined);
  const [error, setError] = useDashboardState<string | undefined>('presets/error', undefined);
  const [busy, setBusy, busyState] = useDashboardState('presets/busy', false);

  /** `readPresetSettings` never rejects: a failed read resolves to `{ ok: false, error }`. */
  const load = (isCancelled: () => boolean = () => false): Promise<void> =>
    readPresetSettings().then((result) => {
      if (isCancelled() || busyState.state || viewState.state !== undefined) return;
      if (result.ok) {
        setView(result.presets);
        setError(undefined);
      } else setError(result.error);
    });

  useEffect(() => {
    if (viewState.state !== undefined) return;
    let cancelled = false;
    void load(() => cancelled);
    return () => {
      cancelled = true;
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps -- `load` reads only the store handles listed here.
  }, [viewState, busyState, setView, setError]);

  const makeDefault = async (name: string): Promise<void> => {
    if (busyState.state || !view) return;
    setBusy(true);
    let result: Awaited<ReturnType<typeof writePresetSettings>>;
    try {
      result = await writePresetSettings({ defaultPreset: name, expectedHash: view.hash });
    } finally {
      setBusy(false);
    }
    if (result.ok) {
      setView(result.presets);
      setError(undefined);
    } else {
      setError(result.error);
      // The store handles are stable, so the load effect will not re-run; read the file again here,
      // then say why the choice did not apply (a successful load clears the error).
      if (result.conflict) {
        setView(undefined);
        await load();
        if (viewState.state !== undefined)
          setError(
            t('webDashboard.settings.presets.reloaded', '{error} Po reloaded them, so pick again.', {
              error: result.error,
            }),
          );
      }
    }
  };

  const description = isSignedInWorkerOrigin
    ? t(
        'webDashboard.settings.presets.cloudDescription',
        'A preset is the set of Po plugins a session starts with. New sessions use the default. A workspace can choose its own.',
      )
    : t(
        'webDashboard.settings.presets.hostDescription',
        'A preset is the set of Po plugins a session starts with. A session runs one preset, and new sessions start with the default. A workspace can pick its own.',
      );
  const shown =
    view?.presets.find((preset) => preset.name === selected) ??
    view?.presets.find((preset) => preset.name === view.defaultPreset) ??
    view?.presets[0];

  return (
    <SettingsPage data-testid="preset-settings">
      {embedded ? null : (
        <SettingsHeader>
          <SettingsTitle>{t('webDashboard.settings.presets.title', 'Presets')}</SettingsTitle>
          <SettingsDescription>{description}</SettingsDescription>
        </SettingsHeader>
      )}

      {view === undefined && error !== undefined ? (
        <SettingsCard>
          <SettingsRow data-testid="preset-settings-error" title={error}>
            <SettingsRowText role="alert">
              <SettingsRowTitle>
                {t('webDashboard.settings.presets.readError', "Po couldn't read your presets just now")}
              </SettingsRowTitle>
              <SettingsRowDescription>
                {t(
                  'webDashboard.settings.presets.readErrorDetail',
                  'Nothing has changed. New sessions start as they did before.',
                )}
              </SettingsRowDescription>
            </SettingsRowText>
            <Button variant="outline" size="sm" onClick={() => void load()}>
              {t('webDashboard.settings.presets.retry', 'Try again')}
            </Button>
          </SettingsRow>
        </SettingsCard>
      ) : null}
      {view !== undefined && error !== undefined ? (
        <p role="alert" data-testid="preset-settings-error" className="text-sm leading-relaxed text-po-red">
          {error}
        </p>
      ) : null}
      {view === undefined && error === undefined ? (
        <SettingsCard role="status" aria-busy className="gap-4 p-5">
          <span className="sr-only">{t('webDashboard.settings.presets.reading', 'Reading presets')}</span>
          <Skeleton className="h-4 w-48" />
          <Skeleton className="h-4 w-72" />
        </SettingsCard>
      ) : null}

      {view === undefined ? null : (
        <SettingsSection>
          <SettingsSectionHeader>
            <SettingsSectionTitle>{t('webDashboard.settings.presets.title', 'Presets')}</SettingsSectionTitle>
            <span className="text-sm text-po-dim tabular-nums">{presetCount(t, view.presets.length)}</span>
            {embedded ? <SettingsSectionDescription>{description}</SettingsSectionDescription> : null}
          </SettingsSectionHeader>
          {view.presets.length === 0 ? (
            <SettingsCard>
              <SettingsRow data-testid="preset-settings-empty">
                <SettingsRowText>
                  <SettingsRowTitle>{t('webDashboard.settings.presets.empty', 'No presets yet')}</SettingsRowTitle>
                  <SettingsRowDescription>
                    {isSignedInWorkerOrigin ? (
                      t('webDashboard.settings.presets.cloudEmpty', 'No presets are available yet.')
                    ) : (
                      <>
                        {' '}
                        {t('webDashboard.settings.presets.emptyRun', 'Run')}{' '}
                        <code className="font-mono">{'po init' /* no-untranslated-jsx: ignore - CLI command. */}</code>{' '}
                        {t('webDashboard.settings.presets.emptyWriteStarter', 'to write the starter presets.')}
                      </>
                    )}
                  </SettingsRowDescription>
                </SettingsRowText>
              </SettingsRow>
            </SettingsCard>
          ) : (
            <SettingsCard asChild>
              <ul>
                {view.presets.map((preset) => {
                  const isDefault = preset.name === view.defaultPreset;
                  const isShown = preset.name === shown?.name;
                  return (
                    <SettingsRow key={preset.name} asChild className={isShown ? 'bg-po-deep' : undefined}>
                      <li data-testid={`preset-${preset.name}`}>
                        {/* prefer-shared-primitive: ignore -- a multi-line row selector; Button centres a one-line label. */}
                        <button
                          type="button"
                          aria-current={isShown ? 'true' : undefined}
                          onClick={() => setSelected(preset.name)}
                          className="min-w-0 flex-1 rounded-md text-left focus-visible:outline-none focus-visible:ring-2 focus-visible:ring-po-green"
                        >
                          <SettingsRowText>
                            <SettingsRowTitle className="flex items-center gap-2 first-letter:normal-case">
                              <span className="font-mono">{preset.name}</span>
                              {isDefault ? (
                                <Badge tone="green">{t('webDashboard.settings.presets.default', 'Default')}</Badge>
                              ) : null}
                            </SettingsRowTitle>
                            {preset.description ? (
                              <SettingsRowDescription>{preset.description}</SettingsRowDescription>
                            ) : null}
                            <SettingsRowDescription>
                              {summary(t, preset, view.alwaysIncluded.length)}
                            </SettingsRowDescription>
                          </SettingsRowText>
                        </button>
                        <DropdownMenu>
                          <DropdownMenuTrigger asChild>
                            <Button
                              variant="ghost"
                              size="icon"
                              aria-label={t('webDashboard.settings.presets.actions', 'Actions for {name}', {
                                name: preset.name,
                              })}
                              data-testid={`preset-actions-${preset.name}`}
                            >
                              <KebabIcon aria-hidden className="size-4" />
                            </Button>
                          </DropdownMenuTrigger>
                          <DropdownMenuContent align="end">
                            <DropdownMenuItem
                              disabled={isDefault || busy}
                              data-testid={`preset-make-default-${preset.name}`}
                              onSelect={() => void makeDefault(preset.name)}
                            >
                              {t('webDashboard.settings.presets.makeDefault', 'Make default')}
                            </DropdownMenuItem>
                          </DropdownMenuContent>
                        </DropdownMenu>
                      </li>
                    </SettingsRow>
                  );
                })}
              </ul>
            </SettingsCard>
          )}
        </SettingsSection>
      )}

      {view === undefined || shown === undefined ? null : (
        <SettingsSection>
          <SettingsSectionHeader>
            <SettingsSectionTitle>
              {t('webDashboard.settings.presets.in', 'In')} <span className="font-mono">{shown.name}</span>
            </SettingsSectionTitle>
          </SettingsSectionHeader>
          <SettingsSectionDescription>
            {t(
              'webDashboard.settings.presets.layersDetail',
              'Its layers load in this order, each with the Po plugins it bundles.',
            )}
          </SettingsSectionDescription>
          <SettingsCard asChild>
            <ul data-testid="preset-layers">
              {shown.layers.length > 0 ? (
                shown.layers.map((layer) => (
                  <SettingsRow key={layer.name} asChild>
                    <li>
                      <SettingsRowText>
                        <SettingsRowTitle className="font-mono first-letter:normal-case">{layer.name}</SettingsRowTitle>
                      </SettingsRowText>
                      <span className="flex flex-wrap justify-end gap-1.5">
                        {layer.packages.map((pkg) => (
                          <Badge key={pkg} className="font-mono">
                            {pkg}
                          </Badge>
                        ))}
                      </span>
                    </li>
                  </SettingsRow>
                ))
              ) : (
                <SettingsRow asChild>
                  <li>
                    <SettingsRowText>
                      <SettingsRowTitle>{t('webDashboard.settings.presets.noLayers', 'No layers')}</SettingsRowTitle>
                      <SettingsRowDescription>
                        {t(
                          'webDashboard.settings.presets.noLayersDetail',
                          'Sessions on this preset get only the Po plugins every preset includes.',
                        )}
                      </SettingsRowDescription>
                    </SettingsRowText>
                  </li>
                </SettingsRow>
              )}
            </ul>
          </SettingsCard>
        </SettingsSection>
      )}

      {view === undefined || view.alwaysIncluded.length === 0 ? null : (
        <SettingsSection>
          <SettingsSectionHeader>
            <SettingsSectionTitle>
              {t('webDashboard.settings.presets.alwaysIncluded', 'Always included')}
            </SettingsSectionTitle>
            <span className="text-sm text-po-dim tabular-nums">{pluginCount(t, view.alwaysIncluded.length)}</span>
          </SettingsSectionHeader>
          <SettingsSectionDescription>
            {t('webDashboard.settings.presets.alwaysIncludedDetail', 'Every preset starts with these.')}
          </SettingsSectionDescription>
          <SettingsCard className="p-4">
            <div className="flex flex-wrap gap-1.5">
              {view.alwaysIncluded.map((pkg) => (
                <Badge key={pkg} className="font-mono">
                  {pkg}
                </Badge>
              ))}
            </div>
          </SettingsCard>
        </SettingsSection>
      )}
    </SettingsPage>
  );
}
