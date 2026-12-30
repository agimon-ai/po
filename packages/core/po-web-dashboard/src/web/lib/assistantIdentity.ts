import {
  assistantDisplayName,
  COORDINATOR_SESSION_PROVENANCE,
  isAssistantSession,
} from '@agimon-ai/po-core/hubChannel';
import { t } from '@agimon-ai/po-core/web';

import type { SessionSummary } from '../../types/hub';

// po-assistant-terminology: ignore - 'bot' is a legacy field on the session wire.
type IdentitySummary = Pick<SessionSummary, 'name' | 'profile' | 'identity' | 'bot' | 'sessionProvenance'>;

export interface AssistantLabel {
  name: string;
  role: string;
}

export const isAssistantSummary = (summary: IdentitySummary): boolean => isAssistantSession(summary);

export function assistantName(summary: IdentitySummary, displayName?: string): string {
  return assistantDisplayName(summary, displayName) ?? t('webDashboard.home.untitled', 'Untitled');
}

export function assistantRole(summary: IdentitySummary): string {
  return (
    summary.identity?.position?.title ??
    (summary.sessionProvenance === COORDINATOR_SESSION_PROVENANCE
      ? t('webDashboard.assistantIdentity.coordinator', 'Coordinator')
      : t('webDashboard.assistantIdentity.assistant', 'Assistant'))
  );
}

/** What a surface that knows one session calls it: the assistant's name, or the session title. */
export function sessionDisplayName(summary: IdentitySummary): string {
  return isAssistantSummary(summary) ? assistantName(summary) : summary.name;
}

/** One label per assistant. Two that would read the same also say their workspace, then their session title. */
export function assistantLabels(
  entries: readonly { id: string; summary: IdentitySummary; displayName?: string; workspace?: string }[],
): ReadonlyMap<string, AssistantLabel> {
  let rows = entries
    .filter(({ summary }) => isAssistantSummary(summary))
    .map(({ id, summary, displayName, workspace }) => {
      const name = assistantName(summary, displayName);
      const role = assistantRole(summary);
      const sameName = summary.name.trim() === name;
      const prefix = name + ' · ';
      return {
        id,
        label: { name, role: sameName && role.startsWith(prefix) ? role.slice(prefix.length) : role },
        qualifiers: [workspace, sameName ? undefined : summary.name],
      };
    });
  for (const step of [0, 1]) {
    const seen = new Map<string, number>();
    const key = ({ name, role }: AssistantLabel) => JSON.stringify([name, role]);
    for (const { label } of rows) seen.set(key(label), (seen.get(key(label)) ?? 0) + 1);
    rows = rows.map((row) => {
      const qualifier = row.qualifiers[step];
      if ((seen.get(key(row.label)) ?? 0) < 2 || !qualifier) return row;
      return { ...row, label: { ...row.label, role: row.label.role + ' · ' + qualifier } };
    });
  }
  return new Map(rows.map(({ id, label }) => [id, label]));
}
