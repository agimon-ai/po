import { PO_CLOUD_HOST_ID, useT } from '@agimon-ai/po-core/web';
import { useEffect, useState } from 'react';

import type { ReviewWorkspace, SelectedWorkspace } from '../../components/accountRelay';
import { splitHostId } from '../../lib/hostIdentity';
import { readSharingRoster, requestSharing, sessionAudience, type SharingAccess } from '../../lib/sessionSharing';
import { useRailEntries } from '../../stores/sessionsStore';
import { SessionInventoryView, type InventoryRow } from './SessionInventoryView';
import { SessionSharing } from './SessionSharing';

export function inventoryLocation(
  id: string,
  workspaceId: string | undefined,
  selection: readonly SelectedWorkspace[] | undefined,
): Pick<InventoryRow, 'host' | 'remote'> | undefined {
  const host = splitHostId(id);
  if (host) return host.hostId === PO_CLOUD_HOST_ID ? { host: 'Cloud', remote: 'Cloud sign-in' } : undefined;
  const selected = selection?.some(
    (workspace) => workspace.workspaceId === workspaceId && workspace.sessionIds.includes(id),
  );
  return { host: 'This Mac', remote: selected === undefined ? 'Unknown' : selected ? 'Your phone' : 'Off' };
}

// The roster names confirmed grants. It never contributes grants of its own.
async function readRow(row: InventoryRow, workspaceId: string, signal: AbortSignal) {
  const access: SharingAccess & { crossPersonChat?: boolean } = await requestSharing(
    row.id,
    workspaceId,
    undefined,
    signal,
  );
  row.access = access;
  if (
    row.host !== 'Cloud' ||
    !access.owner?.org ||
    access.level !== 'own' ||
    access.namedOnly !== true ||
    sessionAudience(access) !== 'Named readers'
  )
    return;
  const roster = await readSharingRoster(PO_CLOUD_HOST_ID, access.owner, signal);
  const subjects = new Set([...(access.view ?? []), ...access.interact]);
  const readers = roster.people.filter((person) => subjects.has(person.subject));
  if (readers.length === subjects.size) row.readers = readers;
}

/** Mount only for the active verified account and remount on identity changes. */
export function SessionInventory({
  selection,
  inventory,
}: {
  selection?: readonly SelectedWorkspace[];
  inventory?: ReviewWorkspace[];
}) {
  const t = useT();
  const entries = useRailEntries();
  const [revision, refresh] = useState(0);
  const [snapshot, setSnapshot] = useState<{
    entries: typeof entries;
    selection: typeof selection;
    revision: number;
    rows: InventoryRow[];
  }>();
  const untitled = t('webDashboard.session.untitled', 'Untitled');
  useEffect(() => {
    const controller = new AbortController();
    const rows: InventoryRow[] = [];
    const sessions = new Map<string, { workspaceId?: string; name?: string }>();
    for (const workspace of inventory ?? [])
      for (const session of workspace.sessions) {
        if (!splitHostId(session.sessionId))
          sessions.set(session.sessionId, { workspaceId: workspace.workspaceId, name: session.title });
      }
    for (const [id, { summary }] of Object.entries(entries)) sessions.set(id, summary);
    const queue = Array.from(sessions).flatMap(([id, summary]) => {
      const location = inventoryLocation(id, summary.workspaceId, selection);
      if (!location) return [];
      const row: InventoryRow = { id, name: summary.name || untitled, ...location };
      rows.push(row);
      return summary.workspaceId ? [{ row, workspaceId: summary.workspaceId }] : [];
    });
    async function worker() {
      while (!controller.signal.aborted) {
        const item = queue.shift();
        if (!item) return;
        try {
          await readRow(item.row, item.workspaceId, controller.signal);
        } catch {
          /* Missing access stays unknown. */
        }
      }
    }
    void Promise.all(Array.from({ length: 4 }, worker)).then(() => {
      if (!controller.signal.aborted) setSnapshot({ entries, selection, revision, rows });
    });
    return () => controller.abort();
  }, [entries, selection, revision, untitled, inventory]);
  if (!snapshot || snapshot.entries !== entries || snapshot.selection !== selection || snapshot.revision !== revision)
    return <p role="status">{t('webDashboard.inventory.loading', 'Checking session access…')}</p>;
  return (
    <SessionInventoryView
      rows={snapshot.rows}
      review={(row, close) => (
        <SessionSharing
          sessionId={row.id}
          onClose={() => {
            close();
            refresh((value) => value + 1);
          }}
        />
      )}
    />
  );
}
