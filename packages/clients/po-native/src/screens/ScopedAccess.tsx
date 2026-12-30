import { useT } from '@agimon-ai/po-core/native';
import { Button, Input } from '@agimon-ai/po-native-components';
import { useState } from 'react';

import type { CloudHostRecord } from '../services/cloudHosts';
import { Group, NavRow, Row, SectionPage } from './SettingsScreen';

export function HostPickerView({
  cloud,
  hosts,
  team,
  failed,
  choose,
  onRetry,
}: {
  cloud: CloudHostRecord;
  hosts?: CloudHostRecord[];
  team: string;
  failed?: boolean;
  choose: (host: CloudHostRecord) => void;
  onRetry: () => void;
}) {
  const t = useT();
  return (
    <SectionPage lede={t('native.shared.chooseHost', 'Choose a host')}>
      <Group label="Po Cloud">
        <NavRow
          title={team}
          value={t('native.shared.workspace', 'Team workspace')}
          onPress={() => choose(cloud)}
          last
        />
      </Group>
      <Group label={t('native.shared.linked', 'Your linked computers')}>
        {hosts?.map((host, i) => {
          const item = host.computer!;
          const props = { title: host.displayName ?? host.label, last: i === hosts.length - 1 };
          if (
            !item.terminal &&
            item.state === 'online' &&
            item.protocolVersion === 1 &&
            item.grantEpoch &&
            item.publicKey
          )
            return (
              <NavRow
                key={host.id}
                {...props}
                value={
                  item.authorizedCount === undefined
                    ? t('native.shared.available', 'Available')
                    : t('native.shared.count', 'Available · {count} sessions', { count: item.authorizedCount })
                }
                onPress={() => choose(host)}
              />
            );
          const status =
            item.terminal || item.state === 'host_stopped'
              ? t('native.shared.stopped', 'Stopped')
              : item.state === 'linked_off'
                ? t('native.shared.off', 'Remote access off')
                : item.state === 'offline'
                  ? t('native.shared.offline', 'Offline')
                  : t('native.shared.update', 'Update required');
          return <Row key={host.id} {...props} description={status} />;
        })}
        {hosts?.length === 0 ? <Row title={t('native.shared.none', 'No linked computers')} last /> : null}
        {!hosts && !failed ? <Row title={t('native.shared.loading', 'Connecting…')} last /> : null}
      </Group>
      {failed ? (
        <Row title={t('native.shared.failed', 'Could not confirm access. Check your connection.')} last />
      ) : null}
      {failed ? (
        <Button variant="ghost" onPress={onRetry}>
          {t('native.shared.retry', 'Check again')}
        </Button>
      ) : null}
    </SectionPage>
  );
}

export function ConnectionEnded({ onChoose }: { onChoose: () => void }) {
  const t = useT();
  return (
    <SectionPage lede={t('native.shared.ended', 'Connection ended')}>
      <Group label={t('native.shared.remoteStopped', 'Remote access stopped')}>
        <Row
          title={t('native.shared.gone', 'Sessions are no longer available')}
          description={t('native.shared.reconnect', 'Check remote access on the Mac before reconnecting.')}
          last
        />
      </Group>
      <Button size="lg" onPress={onChoose}>
        {t('native.shared.anotherHost', 'Choose another host')}
      </Button>
    </SectionPage>
  );
}

export interface RelayRights {
  view: true;
  send: boolean;
  start: boolean;
  reviewApprovals: boolean;
}
export function SelectedSessionsView({
  label,
  permissions,
  rights,
  groups,
  onOpen,
  onPermissions,
  onDisconnect,
}: {
  label: string;
  permissions: boolean;
  rights: RelayRights;
  groups: { id: string; name: string; count: number; sessions: { id: string; title: string; review: boolean }[] }[];
  onOpen: (id: string) => void;
  onPermissions: () => void;
  onDisconnect: () => Promise<boolean>;
}) {
  const t = useT();
  const [query, setQuery] = useState('');
  const [failed, setFailed] = useState(false);
  const [disconnecting, setDisconnecting] = useState(false);
  const check = t('native.shared.permissions', 'Check my permissions');
  const error = t('native.shared.failed', 'Could not confirm access. Check your connection.');
  if (permissions) {
    const actions: [boolean, string][] = [
      [rights.view, t('native.shared.view', 'View sessions')],
      [rights.send, t('native.shared.send', 'Send messages')],
      [rights.start, t('native.shared.new', 'Start sessions')],
      [rights.reviewApprovals, t('native.shared.review', 'Review approvals')],
    ];
    const describe = (value: boolean) => {
      if (rights.send && !rights.start && !rights.reviewApprovals)
        return value
          ? t('native.shared.viewSend', 'View sessions and send messages')
          : t('native.shared.startReview', 'Start sessions or review approvals');
      return actions
        .filter(([allowed]) => allowed === value)
        .map(([, name]) => name)
        .join(', ');
    };
    return (
      <SectionPage lede={check}>
        <Group label={label} hint={t('native.shared.only', 'Only the Mac can change these permissions.')}>
          {groups.map(({ id, name, count }, i) => (
            <Row
              key={id}
              title={name}
              description={t('native.shared.selected', '{count} selected sessions', { count })}
              last={i === groups.length - 1}
            />
          ))}
        </Group>
        <Group label={t('native.shared.actions', 'Actions')}>
          <Row title={t('native.shared.allowed', 'Allowed')} description={describe(true)} />
          {describe(false) ? (
            <Row title={t('native.shared.denied', 'Not allowed')} description={describe(false)} />
          ) : null}
          <Row
            title={t('native.shared.protected', 'Protected on the Mac')}
            description={t('native.shared.settings', 'Settings and session access')}
            last
          />
        </Group>
        {failed ? <Row title={error} last /> : null}
        <Button
          variant="ghost"
          size="lg"
          disabled={disconnecting}
          onPress={() => {
            setDisconnecting(true);
            void onDisconnect()
              .catch(() => false)
              .then((done) => {
                if (!done) {
                  setFailed(true);
                  setDisconnecting(false);
                }
              });
          }}
        >
          {t('native.shared.disconnect', 'Disconnect this phone')}
        </Button>
      </SectionPage>
    );
  }
  const field = t('native.shared.search', 'Search sessions');
  const count = groups.reduce((n, group) => n + group.count, 0);
  const results = groups.flatMap(({ id, name, count, sessions: list }) => {
    const matches = list.filter((row) => row.title.toLocaleLowerCase().includes(query.trim().toLocaleLowerCase()));
    return matches.length
      ? [
          <Group key={id} label={name + ' · ' + count}>
            {matches.map((row, i) => (
              <NavRow
                key={row.id}
                title={row.title}
                value={row.review ? t('native.shared.ready', 'Ready for review') : undefined}
                onPress={() => onOpen(row.id)}
                last={i === matches.length - 1}
              />
            ))}
          </Group>,
        ]
      : [];
  });
  return (
    <SectionPage lede={t('native.shared.total', '{host} · {count} sessions', { host: label, count })}>
      <Input accessibilityLabel={field} placeholder={field} value={query} onChangeText={setQuery} />
      {results.length ? (
        results
      ) : (
        <Group label={field}>
          <Row
            title={t('native.shared.empty', 'No matching sessions')}
            description={t('native.shared.other', 'Try a different search.')}
            last
          />
        </Group>
      )}
      <Button variant="ghost" onPress={onPermissions}>
        {check}
      </Button>
    </SectionPage>
  );
}
