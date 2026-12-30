import { useT } from '@agimon-ai/po-core/native';
import { sessionsStore, splitHostId, workspacesStore } from '@agimon-ai/po-web-dashboard/core';
import { useStore } from '@tanstack/react-store';
import { useEffect, useRef, useState } from 'react';

import { HostPickerView, SelectedSessionsView, type RelayRights } from '../screens/ScopedAccess';
import { Row, SectionPage } from '../screens/SettingsScreen';
import { InvitationView } from '../screens/SharedAccount';
import { hostedInvitation } from '../services/accountClient';
import type { CloudHostRecord } from '../services/cloudHosts';
import { cloudApiSend, refreshCloudComputers } from './cloudRuntime';

type Invitation = NonNullable<Awaited<ReturnType<typeof hostedInvitation>>>;
type Preview = Awaited<ReturnType<Invitation['preview']>>;
export function InvitationScreen({
  link,
  onSwitch,
  onDone,
}: {
  link: string;
  onSwitch: () => Promise<void>;
  onDone: () => void;
}) {
  const [preview, setPreview] = useState<Preview>();
  const [busy, setBusy] = useState(false);
  const lock = useRef(false);
  const [attempt, retry] = useState(0);
  useEffect(() => {
    let active = true;
    setPreview(undefined);
    void hostedInvitation(link)
      .then((invite) => invite?.preview())
      .then((value) => {
        if (active) setPreview(value ?? { status: 'expired' });
      })
      .catch(() => {
        if (active) setPreview({ status: 'unavailable' });
      });
    return () => {
      active = false;
    };
  }, [link, attempt]);
  const act = async (action: 'accept' | 'decline' | 'switch') => {
    if (lock.current) return;
    lock.current = true;
    setBusy(true);
    try {
      if (action === 'switch') await onSwitch();
      else if (preview?.status === 'pending' && (await preview.answer(action)) === 'done') onDone();
      else setPreview({ status: 'unavailable' });
    } catch {
      setPreview({ status: 'unavailable' });
    } finally {
      lock.current = false;
      setBusy(false);
    }
  };
  return <InvitationView preview={preview} busy={busy} onDone={onDone} act={act} onRetry={() => retry(attempt + 1)} />;
}

export function HostPicker({
  cloud,
  team,
  onSelect,
}: {
  cloud: CloudHostRecord;
  team: string;
  onSelect: (host: CloudHostRecord) => Promise<void>;
}) {
  const [hosts, setHosts] = useState<CloudHostRecord[]>();
  const [failed, setFailed] = useState(false);
  const [attempt, retry] = useState(0);
  const busy = useRef(false);
  useEffect(() => {
    const controller = new AbortController();
    setFailed(false);
    setHosts(undefined);
    void refreshCloudComputers(cloud, {}, controller.signal)
      .then((list) => {
        if (!controller.signal.aborted) setHosts(list ?? []);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [cloud, attempt]);
  const choose = async (host: CloudHostRecord) => {
    if (busy.current) return;
    busy.current = true;
    try {
      await onSelect(host);
    } catch {
      setFailed(true);
    } finally {
      busy.current = false;
    }
  };
  return (
    <HostPickerView
      cloud={cloud}
      hosts={hosts}
      team={team}
      failed={failed}
      choose={choose}
      onRetry={() => retry(attempt + 1)}
    />
  );
}

export function SelectedSessions({
  host,
  connected,
  permissions,
  onOpen,
  onPermissions,
  onDisconnect,
}: {
  host: CloudHostRecord;
  connected: boolean;
  permissions: boolean;
  onOpen: (id: string) => void;
  onPermissions: () => void;
  onDisconnect: () => Promise<boolean>;
}) {
  const t = useT();
  const [failed, setFailed] = useState(false);
  const [rights, setRights] = useState<RelayRights>();
  const entries = useStore(sessionsStore, (state) => state.byId);
  const workspaces = useStore(workspacesStore, (state) => state.byId);
  useEffect(() => {
    const controller = new AbortController();
    setRights(undefined);
    setFailed(false);
    if (!connected || !host.computer) return;
    void cloudApiSend(host)({ method: 'GET', target: '/api/relay/permissions', signal: controller.signal })
      .then(async (response) => {
        const data = response.ok && (await response.json());
        if (
          data?.view !== true ||
          typeof data.send !== 'boolean' ||
          typeof data.start !== 'boolean' ||
          typeof data.reviewApprovals !== 'boolean'
        )
          throw new Error('Invalid permission summary');
        if (!controller.signal.aborted) setRights(data);
      })
      .catch(() => {
        if (!controller.signal.aborted) setFailed(true);
      });
    return () => controller.abort();
  }, [host, connected]);
  const label = host.displayName ?? host.label;
  const error = t('native.shared.failed', 'Could not confirm access. Check your connection.');
  if (!connected || !rights)
    return (
      <SectionPage lede={label}>
        <Row title={failed ? error : t('native.shared.loading', 'Connecting…')} last />
      </SectionPage>
    );
  const groups = new Map<string, { id: string; title: string; review: boolean }[]>();
  for (const [id, entry] of Object.entries(entries)) {
    const summary = entry.summary;
    if (splitHostId(id)?.hostId !== host.id || !summary.workspaceId || entry.attach === 'refused') continue;
    const list = groups.get(summary.workspaceId) ?? [];
    list.push({
      id,
      title: summary.name || t('native.app.session', 'Session'),
      review: rights.reviewApprovals && (summary.pendingApprovalCount ?? 0) > 0,
    });
    groups.set(summary.workspaceId, list);
  }
  const all = [...groups];
  const workspace = (id: string) => workspaces[id]?.name ?? t('native.app.workspace', 'Workspace');
  return (
    <SelectedSessionsView
      label={label}
      permissions={permissions}
      rights={rights}
      groups={all.map(([id, list]) => ({ id, name: workspace(id), sessions: list, count: list.length }))}
      onOpen={onOpen}
      onPermissions={onPermissions}
      onDisconnect={onDisconnect}
    />
  );
}
