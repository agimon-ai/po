import { t, useT } from '@agimon-ai/po-core/web';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState } from 'react';

import { splitHostId } from '../../lib/hostIdentity';
import {
  readSharingRoster,
  requestSharing,
  type SharingAccess,
  type SharingDraft,
  type SharingRoster,
} from '../../lib/sessionSharing';
import { sessionsStore } from '../../stores/sessionsStore';
import { workspaceHostLabelsStore } from '../../stores/workspacesStore';
import { SessionSharingView, type SharingForm } from './SessionSharingView';

const message = (error: unknown) =>
  error instanceof Error
    ? error.message
    : t('webDashboard.session.sharingReadSaveFailed', 'Could not read or save sharing. Try again.');
const noWorkspace = () =>
  t('webDashboard.session.sharingNoWorkspace', 'This session has no workspace on its computer.');
const noTeamOwner = () =>
  t('webDashboard.session.sharingNoTeamOwner', 'This session has no team owner. It remains private.');
const leftTeam = () =>
  t(
    'webDashboard.session.sharingPersonLeft',
    'Someone is no longer on this team. Remove their added access and try again.',
  );
const confirmFailed = (detail: string) =>
  t(
    'webDashboard.session.sharingConfirmFailed',
    'Could not confirm these changes. Your edits are still here. {detail}',
    { detail },
  );

export function SessionSharing({ sessionId, onClose }: { sessionId: string; onClose: () => void }) {
  const t = useT();
  const session = useStore(sessionsStore, (state) => state.byId[sessionId]?.summary);
  const labels = useStore(workspaceHostLabelsStore);
  const hostId = splitHostId(sessionId)?.hostId;
  const [access, setAccess] = useState<SharingAccess>();
  const [roster, setRoster] = useState<SharingRoster>();
  const [draft, setDraft] = useState<SharingForm>({ visibility: 'private', grants: {} });
  const [loading, setLoading] = useState(true);
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState<string>();
  const [attempt, setAttempt] = useState(0);
  const generation = useRef(0);
  const writing = useRef(false);
  const pending = useRef<AbortController | undefined>(undefined);
  const workspaceId = session?.workspaceId;
  useEffect(() => {
    const current = ++generation.current;
    const controller = new AbortController();
    pending.current = controller;
    setLoading(true);
    setAccess(undefined);
    setRoster(undefined);
    setError(undefined);
    void (async () => {
      if (!workspaceId) throw new Error(noWorkspace());
      const read = await requestSharing(sessionId, workspaceId, undefined, controller.signal);
      if (!read.owner?.org) throw new Error(noTeamOwner());
      const team = await readSharingRoster(hostId, read.owner, controller.signal);
      if (controller.signal.aborted || generation.current !== current) return;
      setAccess(read);
      setRoster(team);
      setDraft({
        visibility: read.visibility,
        grants: Object.fromEntries([
          ...(read.view ?? []).map((subject) => [subject, 'view'] as const),
          ...read.interact.map((subject) => [subject, 'interact'] as const),
        ]),
      });
    })()
      .catch((cause: unknown) => {
        if (!controller.signal.aborted && generation.current === current) setError(message(cause));
      })
      .finally(() => {
        if (!controller.signal.aborted && generation.current === current) setLoading(false);
      });
    return () => {
      generation.current++;
      controller.abort();
      pending.current?.abort();
    };
  }, [sessionId, workspaceId, hostId, attempt]);
  const save = async () => {
    if (writing.current || !workspaceId || !access?.owner || access.level !== 'own' || access.inheritedFrom || !roster)
      return;
    writing.current = true;
    const current = generation.current;
    const controller = new AbortController();
    pending.current = controller;
    setSaving(true);
    setError(undefined);
    const sent: SharingDraft = {
      visibility: draft.visibility,
      view: Object.keys(draft.grants).filter((subject) => draft.grants[subject] === 'view'),
      interact: Object.keys(draft.grants).filter((subject) => draft.grants[subject] === 'interact'),
    };
    try {
      const team = await readSharingRoster(hostId, access.owner, controller.signal);
      const subjects = new Set(team.people.map((person) => person.subject));
      if ([...(sent.view ?? []), ...sent.interact].some((subject) => !subjects.has(subject)))
        throw new Error(leftTeam());
      if (generation.current !== current || controller.signal.aborted) return;
      await requestSharing(sessionId, workspaceId, sent, controller.signal);
      if (generation.current === current && !controller.signal.aborted) onClose();
    } catch (cause) {
      if (generation.current === current && !controller.signal.aborted) setError(confirmFailed(message(cause)));
    } finally {
      writing.current = false;
      if (generation.current === current && !controller.signal.aborted) setSaving(false);
    }
  };
  const unavailable = !access || !roster;
  // Keep stale grants visible so the owner can remove them instead of being trapped by roster validation.
  const people = [...(roster?.people ?? [])];
  for (const subject of Object.keys(draft.grants)) {
    if (!people.some((person) => person.subject === subject))
      people.push({
        subject,
        name: subject,
        email: t('webDashboard.session.sharingNotInRoster', 'Not in the current team roster'),
      });
  }
  return (
    <SessionSharingView
      open
      sessionName={session?.name || t('webDashboard.session.untitled', 'Untitled')}
      hostName={
        hostId === undefined
          ? t('webDashboard.session.thisComputer', 'This computer')
          : (labels[hostId] ?? t('webDashboard.session.thisComputer', 'This computer'))
      }
      teamName={roster?.name ?? t('webDashboard.session.sharingThisTeam', 'This session’s team')}
      owner={roster?.people.find((person) => person.subject === access?.owner?.subject)}
      people={people}
      draft={draft}
      namedOnly={access?.namedOnly === true}
      loading={loading}
      saving={saving}
      unavailable={!loading && unavailable}
      readOnly={!loading && (unavailable || access.level !== 'own')}
      inheritedFrom={access?.inheritedFrom?.name}
      error={error}
      onDraft={setDraft}
      onSave={() => void save()}
      onClose={() => !writing.current && onClose()}
      onRetry={!loading && unavailable ? () => setAttempt((value) => value + 1) : undefined}
    />
  );
}
