import { currentLocale, DEFAULT_LOCALE, t, useT } from '@agimon-ai/po-core/native';
import { Badge, Button, Dot, EmptyState, fontOf, Spinner } from '@agimon-ai/po-native-components';
import type { RemoteAccessStateView, TunnelConfig } from '@agimon-ai/po-remote/remoteContract';
import { deviceCategories } from '@agimon-ai/po-web-components/text';
import { useCallback, useEffect, useState } from 'react';
import { Alert, ScrollView, Text } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { type HostRecord, loadHost } from '../services/deviceTrust';
import {
  disableRemote,
  endRemoteSession,
  NO_REMOTE_ACCESS,
  readRemote,
  revokeTrustedDevice,
} from '../services/settingsApi';
import { ErrorLine, Group, OnComputer, remoteSummary, Row, SessionRow } from './SettingsScreen';

/*
 * Remote control at web parity, minus what stays on the computer: turning access on, tunnel settings and
 * pairing codes. The phone may turn access off (the panic button) and revoke devices. Device trust stays
 * app-owned: a plugin's transport refuses `/api/remote`. Session MCP clients live in each session's Insert menu;
 * connecting new clients stays on the computer.
 */

const MINUTE = 60_000;
const HOUR = 60 * MINUTE;
/**
 * "just now", "5 min ago", "3 h ago", "yesterday", or the date; an unparsable value is shown as sent.
 * English keeps these short words; another language reads them from Intl in its own grammar.
 */
export function lastSeen(iso: string, now = Date.now()): string {
  const time = Date.parse(iso);
  if (Number.isNaN(time)) return iso;
  const age = now - time;
  const locale = currentLocale();
  // Hermes may ship without Intl.RelativeTimeFormat; English words then stand in.
  if (locale === DEFAULT_LOCALE || typeof Intl.RelativeTimeFormat !== 'function') {
    if (age < MINUTE) return 'just now';
    if (age < HOUR) return `${String(Math.floor(age / MINUTE))} min ago`;
    if (age < 24 * HOUR) return `${String(Math.floor(age / HOUR))} h ago`;
    if (age < 48 * HOUR) return 'yesterday';
    return new Date(time).toLocaleDateString();
  }
  const relative = new Intl.RelativeTimeFormat(locale, { numeric: 'auto', style: 'short' });
  if (age < MINUTE) return relative.format(0, 'second');
  if (age < HOUR) return relative.format(-Math.floor(age / MINUTE), 'minute');
  if (age < 24 * HOUR) return relative.format(-Math.floor(age / HOUR), 'hour');
  if (age < 48 * HOUR) return relative.format(-1, 'day');
  return new Date(time).toLocaleDateString(locale);
}

function tunnelLabel(tunnel: TunnelConfig): string {
  // The name is often Cloudflare's tunnel UUID; the hostname is what people recognise.
  // A Tailcat address is a secret, so it is never shown.
  switch (tunnel.kind) {
    case 'quick':
      return t('native.remote.tunnel.quick', 'Quick tunnel');
    case 'tailcat':
      return t('native.remote.tunnel.tailcat', 'Tailcat');
    case 'tailscale':
      return t('native.remote.tunnel.tailscale', 'Tailscale · {hostname}', { hostname: tunnel.hostname });
    default:
      return t('native.remote.tunnel.named', 'Named tunnel · {hostname}', { hostname: tunnel.hostname });
  }
}

/** How this phone reaches the computer, from its own saved route; the host's tunnel setting is only context. */
export function connectedVia(
  host: Pick<HostRecord, 'relayRoute' | 'tailcat' | 'tlsCertificateSha256'>,
  transport?: RemoteAccessStateView['transport'],
): string {
  if (host.relayRoute) return t('native.remote.via.relay', 'Po Cloud private relay');
  if (host.tailcat) return t('native.remote.via.tailcat', 'Tailcat');
  if (host.tlsCertificateSha256 || transport === 'lan') return t('native.remote.via.lan', 'Local network HTTPS');
  return t('native.remote.via.tunnel', 'Direct tunnel');
}

export interface RemoteControlModel {
  remote?: RemoteAccessStateView;
  /** This phone's saved route to the computer, when it is a paired host. */
  host?: Pick<HostRecord, 'relayRoute' | 'tailcat' | 'tlsCertificateSha256'>;
  error: string;
  busy: boolean;
  turnOff: () => void;
  endSession?: (id: string, label: string) => void;
  revokeDevice: (deviceId: string, label: string) => void;
}

/** Reads the remote state; each write re-reads it. */
export function useRemoteControl(hostId?: string): RemoteControlModel {
  const [remote, setRemote] = useState<RemoteAccessStateView>();
  const [host, setHost] = useState<HostRecord>();
  const [error, setError] = useState('');
  const [busy, setBusy] = useState(false);

  const { phones, sessions } = deviceCategories(undefined, t);
  const loadRemote = useCallback(async () => {
    const result = await readRemote(hostId);
    if ('state' in result) setRemote(result.state);
    else setError(result.error);
  }, [hostId]);

  useEffect(() => {
    void loadRemote();
  }, [loadRemote]);

  useEffect(() => {
    let live = true;
    // Without a saved record the row is left out rather than guessed.
    void loadHost(hostId)
      .then((record) => {
        if (live) setHost(record);
      })
      .catch(() => undefined);
    return () => {
      live = false;
    };
  }, [hostId]);

  const run = (work: () => Promise<{ error: string } | { ok: true }>) => {
    if (busy) return;
    setBusy(true);
    setError('');
    void work()
      .then(async (result) => {
        if ('error' in result) setError(result.error);
        else await loadRemote();
      })
      .finally(() => setBusy(false));
  };

  return {
    ...(remote ? { remote } : {}),
    ...(host ? { host } : {}),
    error,
    busy,
    turnOff: () =>
      Alert.alert(
        t('native.remote.turnOff.title', 'Turn off remote access?'),
        t(
          'native.remote.turnOff.message',
          'This phone disconnects right away, and active Session MCP clients on this host will be revoked. Turn it back on from your computer.',
        ),
        [
          { text: t('native.common.cancel', 'Cancel'), style: 'cancel' },
          {
            text: t('native.remote.turnOff', 'Turn off'),
            style: 'destructive',
            onPress: () => run(() => disableRemote(hostId)),
          },
        ],
      ),
    endSession: (id, label) =>
      Alert.alert(t('native.remote.endTitle', 'End session for {device}?', { device: label }), sessions.impact, [
        { text: t('native.common.cancel', 'Cancel'), style: 'cancel' },
        {
          text: t('native.remote.endSession', 'End session'),
          style: 'destructive',
          onPress: () => run(() => endRemoteSession(id, hostId)),
        },
      ]),
    revokeDevice: (deviceId, label) =>
      Alert.alert(t('native.remote.revoke.title', 'Revoke {device}?', { device: label }), phones.impact, [
        { text: t('native.common.cancel', 'Cancel'), style: 'cancel' },
        {
          text: t('native.remote.revoke', 'Revoke'),
          style: 'destructive',
          onPress: () => run(() => revokeTrustedDevice(deviceId, hostId)),
        },
      ]),
  };
}

export function RemoteControlScreen({
  remote,
  host,
  error,
  busy,
  turnOff,
  revokeDevice,
  endSession,
}: RemoteControlModel) {
  const t = useT();
  const { phones, sessions } = deviceCategories(undefined, t);
  const summary = remote ? remoteSummary(remote) : undefined;
  return (
    <ScrollView contentContainerStyle={styles.content}>
      <Text style={styles.lede}>
        {t(
          'native.remote.lede',
          'Reach this Po from your phone or another computer. Turning access on and pairing happen on your computer.',
        )}
      </Text>
      {error === NO_REMOTE_ACCESS ? (
        <OnComputer>
          {t('native.remote.onComputer.access', 'Remote access and trusted devices change on that computer only.')}
        </OnComputer>
      ) : (
        <ErrorLine>{error}</ErrorLine>
      )}
      {remote && summary ? (
        <>
          <Group label={t('native.remote.access', 'Remote access')}>
            <Row
              title={t('native.remote.access', 'Remote access')}
              description={summary.text}
              leading={<Dot tone={summary.tone} />}
            >
              {remote.status === 'on' || remote.status === 'starting' ? (
                <Button variant="danger-outline" size="sm" disabled={busy} onPress={turnOff}>
                  {t('native.remote.turnOff', 'Turn off')}
                </Button>
              ) : null}
            </Row>
            {host ? (
              <Row
                title={t('native.remote.connectedVia', 'Connected via')}
                description={connectedVia(host, remote.transport)}
              />
            ) : null}
            <Row title={t('native.remote.tunnel', 'Tunnel')} description={tunnelLabel(remote.settings.tunnel)} last />
          </Group>
          <OnComputer>
            {t('native.remote.onComputer.tunnel', 'Tunnel settings and pairing codes change on your computer only.')}
          </OnComputer>
          <OnComputer>
            {t(
              'native.remote.onComputer.mcpClients',
              'Inspect or revoke Session MCP clients from Insert -> MCP clients. Connect new clients on your computer from Session menu -> Connect MCP.',
            )}
          </OnComputer>

          <Group label={phones.title} hint={phones.impact}>
            {remote.trustedDevices.length === 0 ? (
              <EmptyState
                size="compact"
                surface="plain"
                title={t('native.remote.noPhones', 'No paired phones')}
                description={t(
                  'native.remote.trustedDevices.emptyHint',
                  'Devices you pair for remote control show here.',
                )}
              />
            ) : null}
            {remote.trustedDevices.map((device, index) => (
              <Row
                key={device.id}
                title={device.label}
                description={
                  device.lastSeenAt
                    ? t('native.remote.lastSeen', 'Last seen {time}', { time: lastSeen(device.lastSeenAt) })
                    : undefined
                }
                last={index === remote.trustedDevices.length - 1}
              >
                {device.self ? (
                  <Badge tone="green">{t('native.remote.thisPhone', 'This phone')}</Badge>
                ) : (
                  <Button
                    variant="danger-outline"
                    size="sm"
                    disabled={busy}
                    onPress={() => revokeDevice(device.id, device.label)}
                    accessibilityLabel={t('native.remote.revokeDevice', 'Revoke {device}', { device: device.label })}
                  >
                    {t('native.remote.revoke', 'Revoke')}
                  </Button>
                )}
              </Row>
            ))}
          </Group>
          {remote.devices?.length ? (
            <Group label={sessions.title} hint={sessions.impact}>
              {remote.devices.map((device, index) => (
                <SessionRow
                  key={device.id}
                  label={device.label}
                  trustKind={device.trustKind}
                  last={index === remote.devices.length - 1}
                >
                  {device.self ? (
                    <Badge tone="green">{t('native.remote.thisPhone', 'This phone')}</Badge>
                  ) : endSession ? (
                    <Button
                      variant="danger-outline"
                      size="sm"
                      disabled={busy}
                      onPress={() => endSession(device.id, device.label)}
                    >
                      {t('native.remote.endSession', 'End session')}
                    </Button>
                  ) : null}
                </SessionRow>
              ))}
            </Group>
          ) : null}
        </>
      ) : error ? null : (
        <Spinner color="green" label={t('native.remote.reading', 'Reading remote access')} />
      )}
    </ScrollView>
  );
}

const styles = StyleSheet.create((theme) => ({
  content: {
    gap: theme.spacing(5),
    paddingHorizontal: theme.spacing(4),
    paddingTop: theme.spacing(4),
    paddingBottom: theme.spacing(10),
  },
  lede: {
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeightRelaxed.base,
    color: theme.colors.dim,
    paddingHorizontal: theme.spacing(1),
  },
}));
