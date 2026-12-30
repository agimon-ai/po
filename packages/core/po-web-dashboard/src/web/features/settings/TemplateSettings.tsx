import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  CheckIcon,
  RadioGroup,
  RadioGroupCard,
  SettingsNote,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { useEffect, useMemo, useRef } from 'react';

import { reloadWebTemplateDecision, webPluginCompositionStore } from '../../lib/pluginCompositions';
import { hostWebTemplateCatalog } from '../../lib/pluginRegistry';
import { resolveWebTemplate } from '../../lib/templateCatalog';
import { ToolRendererBoundary } from '../../lib/ToolRendererBoundary';
import { useDashboardState } from '../../stores/dashboardStateStore';
import {
  configuredTemplate,
  refreshTemplateConfiguration,
  saveTemplateDefault,
  templateStore,
  runningTemplateStore,
  useTemplateSaveOwner,
  useTemplateGraphics,
  useTemplateConfiguration,
} from '../../stores/templateStore';
import { useWebPluginRegistry } from '../../stores/useWebPluginRegistry';

/**
 * The host's template choice. Workspaces may declare templates, which join this list, but only the host
 * chooses one, so there is no per-workspace target. Picking a layout applies it at once; there is no separate save.
 */
export function TemplateSettings(_props: {
  /** Accepted for callers; the page no longer shows the config file path. */
  isSignedInWorkerOrigin?: boolean;
}) {
  const t = useT();
  const revision = useWebPluginRegistry();
  const configuration = useTemplateConfiguration();
  const decision = useStore(webPluginCompositionStore, (state) => state.template);
  const launchId = decision?.mount.scope === 'workspace' ? decision.mount.workspaceId : undefined;
  const catalog = hostWebTemplateCatalog(launchId);
  const configured = configuredTemplate(configuration);
  const resolved = resolveWebTemplate(catalog.templates, configured);
  const [draft, setDraft] = useDashboardState<string | null>('template/draft', null);
  const choice = draft ?? resolved.template?.id;
  const busy = configuration.saving || configuration.loading;
  const runtime = useStore(runningTemplateStore);
  const running = runtime?.template ?? resolveWebTemplate(catalog.templates, decision?.id ?? configured).template;
  const active =
    running?.translateCopy?.(t).label ??
    running?.label ??
    decision?.id ??
    t('webDashboard.settings.layout.automaticFallback', 'automatic fallback');
  const blocked = busy || configuration.stale || configuration.config === undefined;
  const owner = useMemo(() => ({ runtime }), [runtime]);
  const selected = catalog.templates.find((entry) => entry.id === choice);
  const graphics = useTemplateGraphics(selected, owner, revision, true);
  const canSave = !!selected && (!selected.graphics || graphics.status === 'ready');
  const current = useTemplateSaveOwner(owner, revision, false, choice);
  // The draft that last started a save, so a failed save is not retried until the person acts again.
  const attempted = useRef<string | null>(null);
  async function save(value: string) {
    if (blocked || !canSave) return;
    attempted.current = value;
    if (!(await saveTemplateDefault(value, current))) {
      if (selected?.graphics && current()) graphics.reset();
      return;
    }
    setDraft(null);
    await reloadWebTemplateDecision();
  }
  function applyConfigured(id: string) {
    if (blocked || !canSave || id !== choice || id !== configured || running?.id === id) return;
    attempted.current = null;
    setDraft(null);
    void reloadWebTemplateDecision();
  }
  function reload() {
    void refreshTemplateConfiguration().then(() => {
      if (templateStore.state.host?.error) return;
      setDraft(null);
      void reloadWebTemplateDecision();
    });
  }
  // Apply a picked layout as soon as it can be saved (after any graphics check passes).
  useEffect(() => {
    if (draft === null || draft === configured || blocked || !canSave || attempted.current === draft) return;
    void save(draft);
  });
  // Another window changed the host configuration: load the latest instead of asking the person to.
  useEffect(() => {
    if (configuration.stale && !busy) reload();
    // Only react to the stale flag turning on; a failed reload leaves Retry in the alert.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [configuration.stale]);
  return (
    <SettingsSection data-testid="template-settings" className="@container">
      <SettingsSectionHeader>
        <SettingsSectionTitle>
          {t('webDashboard.settings.layout.title', 'Layout')}{' '}
          <span className="text-sm font-normal text-po-dim">· {t('webDashboard.settings.scope.host', 'Host')}</span>
        </SettingsSectionTitle>
        <SettingsSectionDescription>
          {t(
            'webDashboard.settings.layout.hostDescription',
            'The arrangement Po opens with on this host. Layouts that workspaces provide appear here too.',
          )}
        </SettingsSectionDescription>
      </SettingsSectionHeader>
      <SettingsNote data-testid="template-origin">
        <strong>
          {t('webDashboard.settings.layout.active', 'Currently using {active} in this window', { active })}
        </strong>
        {configuration.saving ? <span> · {t('webDashboard.settings.layout.saving', 'Saving…')}</span> : null}
      </SettingsNote>
      {selected?.graphics && graphics.status !== 'ready' && (graphics.status !== 'idle' || !!configuration.error) && (
        <div className="flex flex-wrap items-center gap-2 text-sm text-po-dim">
          <strong>{selected.translateCopy?.(t).label ?? selected.label}</strong>
          <output>
            {graphics.status === 'checking'
              ? t('webDashboard.graphics.checking', 'Checking compatibility…')
              : graphics.status === 'unsupported'
                ? t('webDashboard.graphics.unsupported', 'WebGL2 is unavailable in this browser.')
                : graphics.status === 'timeout'
                  ? t('webDashboard.graphics.timeout', 'The graphics check timed out.')
                  : graphics.status === 'failed'
                    ? t('webDashboard.graphics.failed', 'This browser could not draw the 3D scene.')
                    : null}
          </output>
          {graphics.status !== 'checking' && (
            <Button size="sm" variant="outline" disabled={busy} onClick={graphics.check}>
              {t('webDashboard.graphics.retry', 'Retry')}
            </Button>
          )}
        </div>
      )}
      <RadioGroup
        aria-label={t('webDashboard.settings.layout.title', 'Layout')}
        value={choice ?? ''}
        onValueChange={(id) => {
          attempted.current = null;
          setDraft(id);
        }}
        className="grid grid-cols-1 gap-3 @lg:grid-cols-2 @3xl:grid-cols-3"
        disabled={blocked}
      >
        {catalog.templates.map((template) => {
          const Preview = template.preview;
          const copy = template.translateCopy?.(t) ?? template;
          const { label, description } = copy;
          const platformNote = copy.platformNote ?? template.platformNote;
          return (
            <RadioGroupCard
              key={template.id}
              disabled={blocked}
              value={template.id}
              data-testid={`template-${template.id}`}
              data-selected={choice === template.id}
              className="flex flex-col gap-3 rounded-lg p-3"
              onClick={() => applyConfigured(template.id)}
            >
              {Preview ? (
                <span
                  aria-hidden
                  data-testid={`template-preview-${template.id}`}
                  className="block aspect-video w-full overflow-hidden rounded border border-po-border-soft bg-po-bg"
                >
                  <ToolRendererBoundary toolName={`${template.id} layout preview`}>
                    {(failed) => (failed ? null : <Preview />)}
                  </ToolRendererBoundary>
                </span>
              ) : null}
              <span className="flex items-start gap-2">
                <span className="flex min-w-0 flex-1 flex-col gap-1">
                  <span className="text-base font-semibold text-po-hi">{label}</span>
                  <span className="text-sm leading-relaxed text-po-dim">{description}</span>
                  {platformNote ? (
                    <span
                      data-testid={`template-platform-note-${template.id}`}
                      className="text-sm leading-relaxed text-po-dim"
                    >
                      {platformNote}
                    </span>
                  ) : null}
                  <span className="font-mono text-sm text-po-dim">{template.pluginId}</span>
                </span>
                {choice === template.id ? <CheckIcon className="size-4 shrink-0 text-po-green" /> : null}
              </span>
            </RadioGroupCard>
          );
        })}
      </RadioGroup>
      {resolved.warning ? <output className="block text-sm text-po-yellow">{resolved.warning}</output> : null}
      {catalog.diagnostics.map((diagnostic, index) => (
        <output key={`${diagnostic.pluginId}:${index}`} className="block text-sm text-po-yellow">
          {diagnostic.message}
        </output>
      ))}
      {configuration.error ? (
        <div className="flex flex-wrap items-center gap-2">
          <p role="alert" data-testid="template-save-error" className="text-sm text-po-red">
            {configuration.stale
              ? t(
                  'webDashboard.settings.layout.conflictRetry',
                  'Configuration changed on this host and the latest version could not be loaded.',
                )
              : configuration.config && draft !== null
                ? t('webDashboard.settings.layout.applyFailed', 'Could not apply this layout. {error}', {
                    error: configuration.error,
                  })
                : configuration.error}
          </p>
          <Button
            data-testid="template-reload"
            size="sm"
            variant="outline"
            disabled={busy}
            onClick={() => {
              if (configuration.config && !configuration.stale && draft !== null) void save(draft);
              else reload();
            }}
          >
            {t('webDashboard.graphics.retry', 'Retry')}
          </Button>
        </div>
      ) : null}
    </SettingsSection>
  );
}
