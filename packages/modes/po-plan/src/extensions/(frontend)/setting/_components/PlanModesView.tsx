import { useT } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  KebabIcon,
  LoadingState,
  PlusIcon,
  SettingsCard,
  SettingsNote,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
  SettingsSection,
  SettingsSectionDescription,
  SettingsSectionHeader,
  SettingsSectionTitle,
} from '@agimon-ai/po-web-components';

import type { PlanModeEntry, PlanModeScope } from '../../../../types/planModes';

export interface PlanModesViewProps {
  /** Which file this page edits: host Settings or a workspace's settings. */
  scope: PlanModeScope;
  /** What this place's Plan picker offers after the built-ins. Absent while loading. */
  modes?: readonly PlanModeEntry[];
  /** Ids past the 30-mode cap. */
  hidden?: readonly string[];
  /** The first load failed: nothing to show yet. */
  loadFailed?: boolean;
  /** A later reread failed: the list is the last good one. */
  stale?: boolean;
  onAdd?: () => void;
  onEdit?: (mode: PlanModeEntry) => void;
  onRemove?: (mode: PlanModeEntry) => void;
  onRetry?: () => void;
}

/** Settings > Plan modes: the built-ins, then each custom mode with where it comes from. */
export function PlanModesView({
  scope,
  modes,
  hidden = [],
  loadFailed,
  stale,
  onAdd,
  onEdit,
  onRemove,
  onRetry,
}: PlanModesViewProps) {
  const t = useT();
  const empty = modes !== undefined && modes.length === 0;
  return (
    <SettingsSection data-testid="plan-modes-settings">
      <SettingsSectionHeader>
        <SettingsSectionTitle>{t('plan.ui.planModes', 'Plan modes')}</SettingsSectionTitle>
        {modes && !empty ? (
          <Button variant="outline" size="sm" onClick={onAdd}>
            <PlusIcon aria-hidden className="size-4" />
            {t('plan.ui.addMode', 'Add mode')}
          </Button>
        ) : null}
      </SettingsSectionHeader>
      <SettingsSectionDescription>
        {scope === 'host'
          ? t(
              'plan.ui.hostModesDescription',
              'A mode gives Plan your own brief, such as how to review code. Modes here reach every session on this computer. Plan stays read-only and still asks you before implementation.',
            )
          : t(
              'plan.ui.workspaceModesDescription',
              "Modes here are saved in this repository's .po/config.yaml and reach sessions in this workspace. A mode with the same id as one on this computer replaces it here.",
            )}
      </SettingsSectionDescription>
      {loadFailed ? (
        <EmptyState
          tone="error"
          title={t('plan.ui.modesLoadFailed', "Couldn't load plan modes")}
          description={t('plan.ui.modesLoadFailedHint', 'Sessions still offer Normal.')}
          action={onRetry ? { label: t('plan.ui.tryAgain', 'Try again'), onAction: onRetry } : undefined}
        />
      ) : modes === undefined ? (
        <LoadingState label={t('plan.ui.loadingModes', 'Loading plan modes')} />
      ) : (
        <SettingsCard>
          <BuiltInRow
            title={t('mode.plan.normal', 'Normal')}
            description={t('plan.ui.normalHint', 'Plans a change step by step.')}
          />
          {empty ? (
            <EmptyState
              size="compact"
              surface="plain"
              title={t('plan.ui.noCustomModes', 'No custom modes yet')}
              description={t(
                'plan.ui.noCustomModesHint',
                'Add one to plan your way, such as a code review or an architecture comparison.',
              )}
              action={onAdd ? { label: t('plan.ui.addMode', 'Add mode'), onAction: onAdd } : undefined}
            />
          ) : (
            modes.map((mode) => <ModeRow key={mode.id} mode={mode} scope={scope} onEdit={onEdit} onRemove={onRemove} />)
          )}
        </SettingsCard>
      )}
      {stale ? (
        <SettingsNote>
          {t(
            'plan.ui.modesStale',
            "Po couldn't reread the config, so this is the last list it read. Sessions keep using it.",
          )}
        </SettingsNote>
      ) : null}
      {hidden.length > 0 ? (
        <SettingsNote>
          {t('plan.ui.modesHidden', 'Plan offers 30 modes at most. Not offered: {ids}.', { ids: hidden.join(', ') })}
        </SettingsNote>
      ) : null}
    </SettingsSection>
  );
}

function BuiltInRow({ title, description }: { title: string; description: string }) {
  const t = useT();
  return (
    <SettingsRow>
      <SettingsRowText>
        <SettingsRowTitle>{title}</SettingsRowTitle>
        <SettingsRowDescription>{description}</SettingsRowDescription>
      </SettingsRowText>
      <Badge>{t('plan.ui.builtIn', 'Built in')}</Badge>
    </SettingsRow>
  );
}

function ModeRow({
  mode,
  scope,
  onEdit,
  onRemove,
}: {
  mode: PlanModeEntry;
  scope: PlanModeScope;
  onEdit?: (mode: PlanModeEntry) => void;
  onRemove?: (mode: PlanModeEntry) => void;
}) {
  const t = useT();
  // Each page edits its own file; a mode from the other file is shown, not edited, here.
  const editable = mode.scope === scope;
  // Said only when it adds to the badge: an override, or a mode this page cannot edit.
  const origin = mode.overridesHost
    ? t('plan.ui.workspaceOverride', 'Replaces the mode with this id on this computer.')
    : mode.scope === 'global'
      ? t('plan.ui.fromGlobal', 'From your Global settings. Change it there.')
      : !editable && mode.scope === 'host'
        ? t('plan.ui.fromHost', 'From this computer. Change it in Settings.')
        : undefined;
  return (
    <SettingsRow>
      <SettingsRowText>
        <SettingsRowTitle>
          {mode.label} <span className="font-mono text-sm font-normal text-po-dim">{mode.id}</span>
        </SettingsRowTitle>
        {mode.description ? <SettingsRowDescription>{mode.description}</SettingsRowDescription> : null}
        {origin ? <SettingsRowDescription>{origin}</SettingsRowDescription> : null}
      </SettingsRowText>
      {mode.scope === 'workspace' ? <Badge tone="blue">{t('plan.mode.workspace', 'workspace')}</Badge> : null}
      {editable ? (
        <DropdownMenu>
          <DropdownMenuTrigger asChild>
            <Button
              variant="ghost"
              size="icon"
              aria-label={t('plan.ui.actionsFor', 'Actions for {mode}', { mode: mode.label })}
            >
              <KebabIcon aria-hidden className="size-4" />
            </Button>
          </DropdownMenuTrigger>
          <DropdownMenuContent align="end">
            <DropdownMenuItem onSelect={() => onEdit?.(mode)}>{t('plan.ui.edit', 'Edit')}</DropdownMenuItem>
            <DropdownMenuItem variant="destructive" onSelect={() => onRemove?.(mode)}>
              {t('plan.ui.remove', 'Remove')}
            </DropdownMenuItem>
          </DropdownMenuContent>
        </DropdownMenu>
      ) : null}
    </SettingsRow>
  );
}
