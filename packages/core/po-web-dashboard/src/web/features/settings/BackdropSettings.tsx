import { DEFAULT_BACKDROP_ID, HOST_SLOTS, NO_BACKDROP, useT } from '@agimon-ai/po-core/web';
import {
  CheckIcon,
  RadioGroup,
  RadioGroupCard,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
} from '@agimon-ai/po-web-components';

import { reloadWebTemplateDecision } from '../../lib/pluginCompositions';
import { hostSlotFills, type ResolvedFill } from '../../lib/pluginRegistry';
import { backdropId, resolveBackdrop } from '../../lib/templateCatalog';
import { ToolRendererBoundary } from '../../lib/ToolRendererBoundary';
import { configuredBackdrop, saveBackdropDefault, useTemplateConfiguration } from '../../stores/templateStore';
import { usePluginSlotProps } from '../../stores/usePluginSlotProps';
import { useWebPluginRegistry } from '../../stores/useWebPluginRegistry';

/** A backdrop names itself with `data: { label, description }` on its fill; its id stands in otherwise. */
function describe(fill: ResolvedFill, t: ReturnType<typeof useT>): { label: string; description?: string } {
  if (backdropId(fill) === DEFAULT_BACKDROP_ID)
    return {
      label: t('webDashboard.settings.backdrop.bamboo', 'Po eucalyptus'),
      description: t(
        'webDashboard.settings.backdrop.bambooDetail',
        'Po in the outback gum bush, painted in watercolour and ink.',
      ),
    };
  const data = (typeof fill.data === 'object' && fill.data !== null ? fill.data : {}) as Record<string, unknown>;
  return {
    label: typeof data.label === 'string' ? data.label : backdropId(fill),
    ...(typeof data.description === 'string' ? { description: data.description } : {}),
  };
}

/** The backdrop itself, live and small: a backdrop fills whatever box it is given. */
function Preview({ fill }: { fill?: ResolvedFill }) {
  const props = usePluginSlotProps(null);
  const Fill = fill?.component;
  return (
    <div aria-hidden className="relative aspect-video w-full overflow-hidden rounded border border-po-border bg-po-bg">
      {fill && Fill ? (
        <ToolRendererBoundary toolName={backdropId(fill)}>
          {(failed) => (failed ? null : <Fill {...props} />)}
        </ToolRendererBoundary>
      ) : null}
    </div>
  );
}

function BackdropCard({
  value,
  label,
  description,
  fill,
  selected,
}: {
  value: string;
  label: string;
  description?: string;
  fill?: ResolvedFill;
  selected: boolean;
}) {
  return (
    <RadioGroupCard
      value={value}
      data-testid={`backdrop-${value}`}
      data-selected={selected}
      className="flex flex-col gap-3 rounded-lg p-3"
    >
      <Preview fill={fill} />
      <span className="flex items-center gap-2">
        <span className="flex min-w-0 flex-1 flex-col">
          <span className="truncate text-base font-semibold text-po-hi">{label}</span>
          {description ? <span className="text-sm text-po-dim">{description}</span> : null}
        </span>
        {selected ? <CheckIcon className="size-4 shrink-0 text-po-green" /> : null}
      </span>
    </RadioGroupCard>
  );
}

/**
 * The one background behind every template. Picking a card saves it to the global config at once,
 * like a theme, so there is nothing to confirm. Exactly one shows; installing a package never
 * switches it on its own.
 */
export function BackdropSettings({ isSignedInWorkerOrigin = false }: { isSignedInWorkerOrigin?: boolean }) {
  const t = useT();
  useWebPluginRegistry();
  const configuration = useTemplateConfiguration();
  const fills = hostSlotFills(HOST_SLOTS.backdrop).filter((fill) => fill.component !== undefined);
  const configured = configuredBackdrop(configuration);
  const shown = resolveBackdrop(fills, configured);
  const current = shown === undefined ? NO_BACKDROP : backdropId(shown);
  const bamboo = fills.find((fill) => backdropId(fill) === DEFAULT_BACKDROP_ID);
  const fromPlugins = fills.filter((fill) => fill !== bamboo);
  const busy = configuration.saving || configuration.loading || configuration.config === undefined;
  const choose = (value: string): void => {
    void saveBackdropDefault(value).then((saved) => {
      if (saved) void reloadWebTemplateDecision();
    });
  };
  const group = 'grid grid-cols-1 gap-3 @md:grid-cols-2 @2xl:grid-cols-3';
  return (
    <SettingsSection data-testid="backdrop-settings" className="@container">
      <SettingsSectionHeader>
        <SettingsSectionTitle>
          {t('webDashboard.settings.backdrop.title', 'Background')}{' '}
          <span className="text-sm font-normal text-po-dim">· {t('webDashboard.settings.scope.host', 'Host')}</span>
        </SettingsSectionTitle>
        <SettingsSectionDescription>
          {isSignedInWorkerOrigin
            ? t(
                'webDashboard.settings.backdrop.cloudDescription',
                'What Po shows behind every layout. Applies straight away.',
              )
            : t(
                'webDashboard.settings.backdrop.hostDescription',
                'What Po shows behind every layout on this host. Applies straight away.',
              )}
        </SettingsSectionDescription>
      </SettingsSectionHeader>
      <RadioGroup
        aria-label={t('webDashboard.settings.backdrop.title', 'Background')}
        className={group}
        value={current}
        onValueChange={choose}
        disabled={busy}
      >
        {bamboo ? (
          <BackdropCard
            value={DEFAULT_BACKDROP_ID}
            {...describe(bamboo, t)}
            fill={bamboo}
            selected={current === DEFAULT_BACKDROP_ID}
          />
        ) : null}
        <BackdropCard
          value={NO_BACKDROP}
          label={t('webDashboard.settings.backdrop.plain', 'Plain')}
          description={t('webDashboard.settings.backdrop.plainDetail', 'Just the theme colour.')}
          selected={current === NO_BACKDROP}
        />
      </RadioGroup>
      {fromPlugins.length > 0 ? (
        <>
          <SettingsSectionTitle>
            {t('webDashboard.settings.appearance.fromPlugins', 'From your plugins')}
          </SettingsSectionTitle>
          <RadioGroup
            aria-label={t('webDashboard.settings.backdrop.pluginBackdrops', 'Backgrounds from your plugins')}
            className={group}
            value={current}
            onValueChange={choose}
            disabled={busy}
          >
            {fromPlugins.map((fill) => (
              <BackdropCard
                key={backdropId(fill)}
                value={backdropId(fill)}
                {...describe(fill, t)}
                fill={fill}
                selected={current === backdropId(fill)}
              />
            ))}
          </RadioGroup>
        </>
      ) : null}
      {configured !== undefined && configured !== NO_BACKDROP && configured !== current ? (
        <output className="block text-sm text-po-yellow">
          {t(
            'webDashboard.settings.backdrop.missing',
            'The chosen background is not installed here, so {name} shows instead.',
            {
              name:
                shown === undefined
                  ? t('webDashboard.settings.backdrop.plainOne', 'the plain one')
                  : describe(shown, t).label,
            },
          )}
        </output>
      ) : null}
      {configuration.error ? (
        <p role="alert" data-testid="backdrop-save-error" className="text-sm text-po-red">
          {configuration.error}
        </p>
      ) : null}
    </SettingsSection>
  );
}
