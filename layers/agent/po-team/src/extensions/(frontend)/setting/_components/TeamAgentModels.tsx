import { useT } from '@agimon-ai/po-core/web';
import { useCallback, useEffect, useState } from 'react';

import {
  TEAM_THINKING_LEVELS,
  type TeamAgentModelDraft,
  type TeamAgentModelOption,
  type TeamAgentModelRow,
  type TeamAgentModelsScope,
} from '../../../../types/teamSettings';
import {
  agentRows,
  type AgentModelsConfig,
  draftEdits,
  loadAgentModels,
  loadModelTierSummaries,
  type ModelTierSummaries,
  saveAgentModels,
} from '../../_lib/agentModels';
import { type TeamAgentModelsViewProps, TeamAgentModelsView } from './TeamAgentModelsView';

type Transport = (input: string, init?: RequestInit) => Promise<Response>;

const PICK_REPOSITORY = (t: (key: string, fallback: string) => string) =>
  t('team.ui.pickARepositoryAboveToChooseItsAgentModels', 'Pick a repository above to choose its agent models.');

const messageOf = (cause: unknown): string => (cause instanceof Error ? cause.message : String(cause));

export interface TeamAgentModelsProps {
  scope: TeamAgentModelsScope;
  /** The repository page's workspace; undefined there means none is picked yet. */
  workspaceId?: string;
  request: Transport;
  requestWithStepUp: Transport;
}

/** Holds the page state; reads and writes live in `_lib/agentModels`. */
export function TeamAgentModels({ scope, workspaceId, request, requestWithStepUp }: TeamAgentModelsProps) {
  const t = useT();
  const [agents, setAgents] = useState<TeamAgentModelRow[]>();
  const [models, setModels] = useState<TeamAgentModelOption[]>([]);
  const [config, setConfig] = useState<AgentModelsConfig>();
  const [drafts, setDrafts] = useState<Record<string, TeamAgentModelDraft>>({});
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  const [saved, setSaved] = useState(false);
  const [tiers, setTiers] = useState<ModelTierSummaries>({});
  const waiting = scope === 'repository' && workspaceId === undefined;

  const show = useCallback(
    (loaded: Awaited<ReturnType<typeof loadAgentModels>>): void => {
      setError(undefined);
      setModels(loaded.models);
      setConfig(loaded.config);
      setAgents(agentRows(loaded.agents, loaded.config, scope, loaded.models));
    },
    [scope],
  );

  const load = async (options?: { clearDrafts?: boolean }): Promise<boolean> => {
    try {
      show(await loadAgentModels(request, workspaceId));
      if (options?.clearDrafts) setDrafts({});
      return true;
    } catch (cause) {
      setError(messageOf(cause));
      return false;
    }
  };

  useEffect(() => {
    if (waiting) return undefined;
    let live = true;
    void loadAgentModels(request, workspaceId).then(
      (loaded) => live && show(loaded),
      (cause: unknown) => live && setError(messageOf(cause)),
    );
    return () => {
      live = false;
    };
  }, [request, show, waiting, workspaceId]);

  useEffect(() => {
    let live = true;
    void loadModelTierSummaries(request).then((loaded) => live && setTiers(loaded));
    return () => {
      live = false;
    };
  }, [request]);

  const onDraft: TeamAgentModelsViewProps['onDraft'] = (agent, key, value) => {
    setSaved(false);
    const savedValue = agents?.find((row) => row.name === agent)?.here?.[key] ?? null;
    const effective = value !== undefined && value === savedValue ? undefined : value;
    setDrafts((current) => {
      const next = { ...current[agent] };
      if (effective === undefined) delete next[key];
      else next[key] = effective;
      const rest = Object.fromEntries(Object.entries(current).filter(([name]) => name !== agent));
      return Object.keys(next).length === 0 ? rest : { ...rest, [agent]: next };
    });
  };

  const onSave = async (): Promise<void> => {
    if (!config || draftEdits(drafts).length === 0) return;
    setBusy(true);
    setSaved(false);
    try {
      const result = await saveAgentModels(requestWithStepUp, workspaceId, { config, scope, drafts });
      if (result.ok) {
        setDrafts({});
        const reloaded = await load();
        if (reloaded) setSaved(true);
        return;
      }
      // A stale file is re-read and the drafts kept, so they can be checked against what it holds now.
      if (result.stale) {
        const reloaded = await load();
        if (reloaded) setError(result.error);
        return;
      }
      setError(result.error);
    } catch (cause) {
      setError(messageOf(cause));
    } finally {
      setBusy(false);
    }
  };

  return (
    <TeamAgentModelsView
      scope={scope}
      agents={agents}
      models={models}
      thinkingLevels={TEAM_THINKING_LEVELS}
      tiers={tiers}
      drafts={drafts}
      busy={busy}
      saved={saved}
      {...(error === undefined ? {} : { error })}
      {...(waiting ? { notice: PICK_REPOSITORY(t) } : {})}
      onDraft={onDraft}
      onSave={() => void onSave()}
      onDiscard={() => {
        setSaved(false);
        setDrafts({});
      }}
      onReload={() => {
        setSaved(false);
        void load({ clearDrafts: true });
      }}
    />
  );
}
