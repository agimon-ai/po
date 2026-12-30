import { useT } from '@agimon-ai/po-core/web';
import {
  Badge,
  Button,
  LoadingState,
  ModelChoice,
  type ModelChoiceTiers,
  SettingsActions,
  SettingsCard,
  SettingsNote,
  SettingsRow,
  SettingsRowDescription,
  SettingsRowText,
  SettingsRowTitle,
} from '@agimon-ai/po-web-components';

import type {
  TeamAgentModelDraft,
  TeamAgentModelKey,
  TeamAgentModelOption,
  TeamAgentModelRow,
  TeamAgentModelSource,
  TeamAgentModelsScope,
} from '../../../../types/teamSettings';
export interface TeamAgentModelsViewProps {
  scope: TeamAgentModelsScope;
  /** Undefined while the list loads. */
  agents: readonly TeamAgentModelRow[] | undefined;
  models: readonly TeamAgentModelOption[];
  thinkingLevels: readonly string[];
  /** Each tier's lead model and thinking, for the Model choice rows. */
  tiers?: ModelChoiceTiers;
  drafts: Readonly<Record<string, TeamAgentModelDraft>>;
  busy?: boolean;
  saved?: boolean;
  error?: string;
  onDraft: (agent: string, key: TeamAgentModelKey, value: string | null | undefined) => void;
  onSave: () => void;
  onDiscard: () => void;
  onReload: () => void;
  /** Shown alone, in place of the list, when there is nothing to edit yet, such as no repository picked. */
  notice?: string;
}

const SOURCE_TEXT = (t: (key: string, fallback: string) => string): Record<TeamAgentModelSource, string> => ({
  'agent file': t('team.ui.fromItsAgentFile', 'from its agent file'),
  'agent setting': t('team.ui.fromAgentSettings', 'from agent settings'),
  'team default': t('team.ui.fromTheTeamDefaults', 'from the Team defaults'),
  'pi settings': t('team.ui.fromPiSettings', 'from Pi settings'),
});

function valueOf(row: TeamAgentModelRow, draft: TeamAgentModelDraft | undefined, key: TeamAgentModelKey): string {
  const pending = draft?.[key];
  return pending === undefined ? (row.here?.[key] ?? '') : (pending ?? '');
}

function isDirty(draft: TeamAgentModelDraft | undefined): boolean {
  return draft !== undefined && Object.keys(draft).length > 0;
}

interface AgentRowProps extends Pick<TeamAgentModelsViewProps, 'models' | 'tiers' | 'busy' | 'onDraft'> {
  row: TeamAgentModelRow;
  draft: TeamAgentModelDraft | undefined;
}

function AgentRow({ row, draft, models, tiers = {}, busy = false, onDraft }: AgentRowProps) {
  const t = useT();
  const dirty = isDirty(draft);
  const modelSetHere = row.here?.model !== undefined;
  const thinkingSetHere = row.here?.thinking !== undefined;
  const setHere = modelSetHere || thinkingSetHere;
  const model = valueOf(row, draft, 'model');
  const thinking = valueOf(row, draft, 'thinking');
  return (
    <SettingsRow
      data-testid={`agent-models-row-${row.name}`}
      data-dirty={dirty}
      changed={setHere}
      className="items-start"
    >
      <SettingsRowText className="gap-1">
        <SettingsRowTitle className="flex min-h-6 flex-wrap items-center gap-x-2 gap-y-1">
          <span className="min-w-0 break-all">{row.name}</span>
          {setHere ? <span className="sr-only">{t('team.ui.setHere', ', set here')}</span> : null}
          {row.fromHost ? (
            <Badge tone="neutral" className="shrink-0">
              {t('team.ui.fromHost', 'From host')}
            </Badge>
          ) : null}
          {dirty ? (
            <Badge tone="cyan" className="shrink-0">
              {t('team.ui.unsaved', 'Unsaved')}
            </Badge>
          ) : null}
          {dirty ? (
            <Button
              variant="ghost"
              size="xs"
              data-testid={`agent-models-revert-${row.name}`}
              disabled={busy}
              onClick={() => {
                onDraft(row.name, 'model', undefined);
                onDraft(row.name, 'thinking', undefined);
              }}
              className="text-po-dim"
            >
              {t('team.ui.revert', 'Revert')}
            </Button>
          ) : setHere ? (
            <Button
              variant="ghost"
              size="xs"
              data-testid={`agent-models-reset-${row.name}`}
              disabled={busy}
              onClick={() => {
                if (row.here?.model !== undefined) onDraft(row.name, 'model', null);
                if (row.here?.thinking !== undefined) onDraft(row.name, 'thinking', null);
              }}
              className="text-po-dim"
            >
              {t('team.ui.reset', 'Reset')}
            </Button>
          ) : null}
        </SettingsRowTitle>
        <SettingsRowDescription>{row.description}</SettingsRowDescription>
        {row.runsOn === undefined ? (
          <span className="text-sm text-po-dim">
            {t('team.ui.runsOnTheSessionSOwnModel', "Runs on the session's own model")}
          </span>
        ) : (
          <span className="text-sm text-po-dim">
            {t('team.ui.runsOn', 'Runs on')}{' '}
            <code className="break-all font-mono text-sm text-po-text">{row.runsOn.model}</code>,{' '}
            {modelSetHere ? t('team.ui.setHereLower', 'set here') : SOURCE_TEXT(t)[row.runsOn.from]}
          </span>
        )}
      </SettingsRowText>
      <ModelChoice
        testId={`agent-models-choice-${row.name}`}
        label={t('team.settings.choiceFor', '{label} for {agent}', {
          label: t('team.ui.model', 'Model'),
          agent: row.name,
        })}
        value={model === '' ? undefined : model}
        thinking={thinking === '' ? undefined : thinking}
        tiers={tiers}
        models={models}
        inheritLabel={t('team.ui.teamDefault', 'Team default')}
        overridden={setHere}
        disabled={busy}
        onChange={(choice) => {
          onDraft(row.name, 'model', choice.model);
          onDraft(row.name, 'thinking', choice.thinking);
        }}
        onReset={() => {
          if (row.here?.model !== undefined) onDraft(row.name, 'model', null);
          if (row.here?.thinking !== undefined) onDraft(row.name, 'thinking', null);
        }}
        className="w-full sm:w-auto"
      />
    </SettingsRow>
  );
}

/** One agent's model and thinking per row. The host draws the page title; this is the body below it. */
export function TeamAgentModelsView(props: TeamAgentModelsViewProps) {
  const t = useT();
  const { scope, agents, drafts, busy = false, saved = false, error, onSave, onDiscard, onReload, notice } = props;
  const dirtyCount = Object.values(drafts).filter(isDirty).length;
  const where = scope === 'host' ? t('team.ui.thisHost', 'this host') : t('team.ui.thisRepository', 'this repository');
  if (notice !== undefined) return <SettingsNote data-testid="agent-models-notice">{notice}</SettingsNote>;
  return (
    <div className="flex min-w-0 flex-col gap-4" data-testid="agent-models">
      {error === undefined || error === '' ? null : (
        <SettingsCard>
          <SettingsRow>
            <SettingsRowText role="alert">
              <SettingsRowTitle>
                {t('team.ui.poCouldnTLoadOrSaveAgentModels', "Po couldn't load or save agent models")}
              </SettingsRowTitle>
              <SettingsRowDescription data-testid="agent-models-error" className="text-po-red">
                {error}
              </SettingsRowDescription>
            </SettingsRowText>
            <Button size="sm" variant="outline" disabled={busy} onClick={onReload}>
              {t('team.ui.reloadAgents', 'Reload agents')}
            </Button>
          </SettingsRow>
        </SettingsCard>
      )}

      {agents === undefined ? (
        error ? null : (
          <LoadingState
            size="compact"
            data-testid="agent-models-loading"
            label={t('team.ui.loadingAgents', 'Loading agents…')}
          />
        )
      ) : agents.length === 0 ? (
        <SettingsCard>
          <SettingsRow>
            <SettingsRowText>
              <SettingsRowTitle>{t('team.ui.noAgentsYet', 'No agents yet')}</SettingsRowTitle>
              <SettingsRowDescription>
                {t(
                  'team.ui.whenYouAddASubagentItShowsUpHereInHelpModeAskPoToAddOne',
                  'Built-in agents inherit the Team defaults above. In Help mode, ask Po to add a custom agent and it will appear here.',
                )}
              </SettingsRowDescription>
            </SettingsRowText>
          </SettingsRow>
        </SettingsCard>
      ) : (
        <SettingsCard>
          {agents.map((row) => (
            <AgentRow key={row.name} {...props} row={row} draft={drafts[row.name]} />
          ))}
        </SettingsCard>
      )}

      {agents === undefined || agents.length === 0 ? null : (
        <SettingsActions>
          <Button
            variant={dirtyCount > 0 ? 'primary' : 'outline'}
            size="sm"
            data-testid="agent-models-save"
            loading={busy}
            disabled={busy || dirtyCount === 0}
            onClick={onSave}
          >
            {t('team.ui.save', 'Save')}
          </Button>
          {dirtyCount === 0 ? null : (
            <Button variant="ghost" size="sm" data-testid="agent-models-discard" disabled={busy} onClick={onDiscard}>
              {t('team.ui.discard', 'Discard')}
            </Button>
          )}
          {saved && dirtyCount === 0 ? (
            <span role="status" aria-live="polite" data-testid="agent-models-saved" className="text-sm text-po-green">
              {t('team.ui.saved', 'Saved')}
            </span>
          ) : null}
          <SettingsNote data-testid="agent-models-note">
            {dirtyCount > 0
              ? dirtyCount === 1
                ? t(
                    'team.settings.oneChanged',
                    "{count} agent changed. Saving writes {where}'s config.yaml for new sessions.",
                    { count: dirtyCount, where },
                  )
                : t(
                    'team.settings.manyChanged',
                    "{count} agents changed. Saving writes {where}'s config.yaml for new sessions.",
                    { count: dirtyCount, where },
                  )
              : t('team.settings.newSessions', 'Changes apply to new sessions on {where}.', { where })}
          </SettingsNote>
        </SettingsActions>
      )}
    </div>
  );
}
