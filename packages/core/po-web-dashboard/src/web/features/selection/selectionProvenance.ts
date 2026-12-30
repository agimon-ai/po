import { t } from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';
import { useEffect, useState } from 'react';

import type { RepositorySettingsView, SettingsOrigin } from '../../../types/settings';
import { splitHostId } from '../../lib/hostIdentity';
import { readRepositorySettings } from '../../lib/settingsApi';
import { workspaceHostLabelsStore, workspacesStore } from '../../stores/workspacesStore';

/** One inherited layer's effective value, as a settings view reports it. */
export interface ProvenanceLayer {
  value?: string | readonly string[];
  origin: SettingsOrigin;
  fromGlobal?: true;
}

export type ProvenanceSource = 'workspace' | 'computer' | 'global' | 'session';

function normalized(value: string | readonly string[] | undefined): string | undefined {
  if (value === undefined) return undefined;
  return typeof value === 'string'
    ? value.trim()
    : [...value]
        .map((item) => item.trim())
        .sort()
        .join(',');
}

/**
 * Where a session's value most likely came from, judged by matching it against the inherited layers.
 * ponytail: a session that explicitly picked the same value as an inherited default shows the inherited
 * label; the upgrade path is a provenance field sent by the server with the selection status.
 */
export function selectionProvenance(
  sessionValue: string | readonly string[],
  layers: readonly ProvenanceLayer[],
): ProvenanceSource {
  const session = normalized(sessionValue);
  if (session === undefined || session === '') return 'session';
  const matches = layers.filter((layer) => normalized(layer.value) === session);
  if (matches.some((layer) => layer.origin === 'repository')) return 'workspace';
  if (matches.some((layer) => layer.origin === 'host')) return 'computer';
  if (matches.some((layer) => layer.fromGlobal === true)) return 'global';
  return 'session';
}

export function provenanceLabel(source: ProvenanceSource, computer: string, workspace: string): string {
  switch (source) {
    case 'workspace':
      return t('webDashboard.sessionSettings.fromSource', 'From {source}', { source: workspace });
    case 'computer':
      return t('webDashboard.sessionSettings.fromSource', 'From {source}', { source: computer });
    case 'global':
      return t('webDashboard.sessionSettings.fromGlobal', 'From Global');
    default:
      return t('webDashboard.sessionSettings.thisSession', 'This session');
  }
}

const views = new Map<string, RepositorySettingsView>();

/**
 * The quiet "From ..." label per selection axis for the active session, derived in the browser from the
 * workspace settings view; undefined until that view has loaded, so nothing guesses before it.
 */
export function useSelectionProvenance(
  workspaceId: string | undefined,
): (axis: string, value: string | readonly string[]) => string | undefined {
  const [view, setView] = useState<RepositorySettingsView | undefined>(
    workspaceId === undefined ? undefined : views.get(workspaceId),
  );
  const workspaceName = useStore(workspacesStore, (state) =>
    workspaceId === undefined ? '' : (state.byId[workspaceId]?.name ?? ''),
  );
  const hostId = workspaceId === undefined ? undefined : splitHostId(workspaceId)?.hostId;
  const hostLabel = useStore(workspaceHostLabelsStore, (labels) => (hostId === undefined ? undefined : labels[hostId]));
  useEffect(() => {
    setView(workspaceId === undefined ? undefined : views.get(workspaceId));
    if (workspaceId === undefined) return;
    let live = true;
    void readRepositorySettings(workspaceId).then((result) => {
      if (!result.ok) return;
      views.set(workspaceId, result.settings);
      if (live) setView(result.settings);
    });
    return () => {
      live = false;
    };
  }, [workspaceId]);
  return (axis, value) => {
    if (view === undefined) return undefined;
    const selection = view.selection[axis as keyof RepositorySettingsView['selection']];
    if (selection === undefined) return undefined;
    const source = selectionProvenance(value, [{ value: selection.effective, origin: selection.origin }]);
    const workspace =
      workspaceName || view.repository.name || t('webDashboard.sessionSettings.thisWorkspace', 'this workspace');
    const computer = hostLabel ?? t('webDashboard.sessionSettings.thisComputer', 'this computer');
    return provenanceLabel(source, computer, workspace);
  };
}
