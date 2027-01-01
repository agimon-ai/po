import { useT } from '@agimon-ai/po-core/native';
import {
  InfoStrip,
  Badge,
  Spinner,
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  EmptyState,
  fontOf,
  Input,
  Label,
  ListRow,
  Panel,
  SectionLabel,
  Switch,
} from '@agimon-ai/po-native-components';
import { type ReactNode, useState } from 'react';
import { Text, View } from 'react-native';
import { StyleSheet } from 'react-native-unistyles';

import { Group, Row } from './SettingsScreen';

export function AccountHostsView({
  hosts,
  onConnect,
  onDetail,
  onShare,
  busy = false,
}: {
  hosts: readonly {
    networkId: string;
    hostId: string;
    label: string;
    pairedId?: string;
    visibility: 'org' | 'member';
    canShare: boolean;
  }[];
  onConnect: () => void;
  onDetail: (id: string) => void;
  onShare: (networkId: string, hostId: string, shared: boolean) => void;
  busy?: boolean;
}) {
  const t = useT();
  return (
    <Group
      label={t('native.hosts.account.label', 'Hosts in your account')}
      hint={t('native.hosts.account.hint', 'Connecting still needs a scanned QR code or pairing link.')}
    >
      {hosts.length ? (
        hosts.map((host) => (
          <View key={`${host.networkId}/${host.hostId}`}>
            <Row
              title={host.label}
              description={`${host.pairedId ? t('native.hosts.account.paired', 'Paired · ') : ''}${host.visibility === 'org' ? t('native.hosts.account.sharedWithOrg', 'Shared with org') : t('native.hosts.account.onlyYou', 'Only you')}`}
              last={!host.canShare}
            >
              <Button
                variant="outline"
                disabled={busy}
                onPress={() => (host.pairedId ? onDetail(host.pairedId) : onConnect())}
              >
                {host.pairedId
                  ? t('native.hosts.details', 'Details')
                  : t('native.hosts.account.scanToConnect', 'Scan to connect')}
              </Button>
            </Row>
            {host.canShare ? (
              <Row
                title={t('native.hosts.account.shareWithOrg', 'Share with org')}
                description={t(
                  'native.hosts.account.shareDescription',
                  'Other members can discover this host. Pairing is still required.',
                )}
                last
              >
                <Switch
                  accessibilityLabel={t('native.hosts.account.shareLabel', 'Share {host} with org', {
                    host: host.label,
                  })}
                  value={host.visibility === 'org'}
                  disabled={busy}
                  onValueChange={(shared) => onShare(host.networkId, host.hostId, shared)}
                />
              </Row>
            ) : null}
          </View>
        ))
      ) : (
        <EmptyState
          size="compact"
          surface="plain"
          title={t('native.hosts.account.empty.title', 'No hosts in this account')}
          description={t('native.hosts.account.empty.description', 'Computers you add to this account show here.')}
        />
      )}
    </Group>
  );
}

export interface HostViewRecord {
  id: string;
  label: string;
  origin: string;
  status: string;
}
export interface HostsViewProps {
  hosts: readonly HostViewRecord[];
  links: readonly { id: string; label: string; status?: string }[];
  onDetail?: (hostUUID: string) => void;
  onForget: (hostUUID: string) => void;
  onUnlink: (linkId: string) => void;
  onAddHost: () => void;
  onLinkHosts: () => void;
  canLink?: boolean;
}
export function HostsView({
  hosts,
  links,
  onForget,
  onDetail,
  onUnlink,
  onAddHost,
  onLinkHosts,
  canLink = true,
}: HostsViewProps) {
  const t = useT();
  return (
    <>
      <Text style={styles.body}>
        {t('native.hosts.list.body', 'Each host has its own connection and trusted plugins.')}
      </Text>
      <Panel style={styles.hosts}>
        {hosts.map((host) => (
          <ListRow
            key={host.id}
            title={host.label}
            description={`${host.origin}\n${host.status}`}
            trailing={
              <Button variant="outline" size="sm" onPress={() => (onDetail ?? onForget)(host.id)}>
                {onDetail ? t('native.hosts.details', 'Details') : t('native.hosts.forget', 'Forget')}
              </Button>
            }
          />
        ))}
      </Panel>
      <Button variant="outline" onPress={onAddHost}>
        {t('native.hosts.addHost', 'Add host')}
      </Button>
      <SectionLabel>{t('native.hosts.hostLinks', 'Host links')}</SectionLabel>
      {links.map((link) => (
        <Panel key={link.id} style={styles.group}>
          <Text style={styles.heading}>{link.label}</Text>
          <Text style={styles.meta}>
            {link.status ?? t('native.hosts.linkedStatus', 'Linked · Matching groups can communicate.')}
          </Text>
          <Button variant="danger-outline" onPress={() => onUnlink(link.id)}>
            {t('native.hosts.unlink', 'Unlink')}
          </Button>
        </Panel>
      ))}
      <Button variant="outline" onPress={onLinkHosts} disabled={!canLink}>
        {t('native.hosts.linkHosts', 'Link hosts')}
      </Button>
      <Text style={styles.meta}>
        {t('native.hosts.list.forgetNote', 'Forgetting a host here keeps its host links. Unlinking is separate.')}
      </Text>
    </>
  );
}

function HostPicker({
  label,
  hosts,
  value,
  onSelect,
}: {
  label: string;
  hosts: readonly HostViewRecord[];
  value: string;
  onSelect: (id: string) => void;
}) {
  return (
    <View style={styles.details}>
      <Label>{label}</Label>
      <DropdownMenu>
        <DropdownMenuTrigger variant="outline" accessibilityLabel={label}>
          {hosts.find((host) => host.id === value)?.label}
        </DropdownMenuTrigger>
        <DropdownMenuContent>
          {hosts.map((host) => (
            <DropdownMenuItem key={host.id} onSelect={() => onSelect(host.id)}>
              {host.label}
            </DropdownMenuItem>
          ))}
        </DropdownMenuContent>
      </DropdownMenu>
    </View>
  );
}
export interface LinkHostsViewProps {
  hosts: readonly HostViewRecord[];
  firstHostUUID: string;
  secondHostUUID: string;
  onFirstHost: (hostUUID: string) => void;
  onSecondHost: (hostUUID: string) => void;
  onConfirm: () => void;
  onCancel: () => void;
  phase?: 'ready' | 'confirm' | 'loading' | 'linked' | 'denied' | 'error';
  error?: string;
  onDone?: () => void;
}
function isQuickTunnel(origin: string): boolean {
  try {
    return new URL(origin).hostname.toLowerCase().replace(/\.$/u, '').endsWith('.trycloudflare.com');
  } catch {
    return false;
  }
}

export function LinkHostsView({
  hosts,
  firstHostUUID,
  secondHostUUID,
  onFirstHost,
  onSecondHost,
  onConfirm,
  onCancel,
  phase = 'ready',
  error,
  onDone,
}: LinkHostsViewProps) {
  const t = useT();
  const second = hosts.find((host) => host.id === secondHostUUID);
  const secondLabel = second?.label ?? t('native.hosts.link.secondFallback', 'The second host');
  return (
    <>
      <Text style={styles.body}>
        {t(
          'native.hosts.link.body',
          'Connect two paired hosts so sessions in matching groups can communicate directly.',
        )}
      </Text>
      <Text style={styles.meta}>
        {t('native.hosts.link.pairingNote', 'Pairing alone does not allow this. Links do not extend to other hosts.')}
      </Text>
      <Panel style={styles.group}>
        <SectionLabel>{t('native.hosts.link.twoHosts', 'Two paired hosts')}</SectionLabel>
        <HostPicker
          label={t('native.hosts.link.first', 'First host')}
          hosts={hosts}
          value={firstHostUUID}
          onSelect={onFirstHost}
        />
        <HostPicker
          label={t('native.hosts.link.second', 'Second host')}
          hosts={hosts}
          value={secondHostUUID}
          onSelect={onSecondHost}
        />
        <Text style={styles.meta}>
          {second && isQuickTunnel(second.origin)
            ? t(
                'native.hosts.link.confirmTunnel',
                '{host} uses a quick tunnel. This phone confirms with its device key and Face ID.',
                {
                  host: secondLabel,
                },
              )
            : t('native.hosts.link.confirmNote', '{host}. This phone confirms with its device key and Face ID.', {
                host: secondLabel,
              })}
        </Text>
      </Panel>
      {error ? (
        <Text style={styles.error} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
      {phase === 'loading' ? (
        <Spinner label={t('native.hosts.link.linking', 'Linking your hosts')} />
      ) : phase === 'linked' ? (
        <Panel style={styles.group}>
          <Badge tone="green">{t('native.hosts.link.linked', 'Hosts linked')}</Badge>
          <Text style={styles.body}>
            {t(
              'native.hosts.link.linkedBody',
              '{first} and {second} can now communicate through matching groups, even after this app closes.',
              {
                first: String(hosts.find((host) => host.id === firstHostUUID)?.label),
                second: String(second?.label),
              },
            )}
          </Text>
          <Button variant="outline" onPress={onDone}>
            {t('native.common.done', 'Done')}
          </Button>
        </Panel>
      ) : (
        <>
          <ListRow
            title={`1. ${hosts.find((host) => host.id === firstHostUUID)?.label}`}
            description={
              phase === 'confirm'
                ? t('native.hosts.link.confirmed', 'Confirmed with Face ID')
                : t('native.hosts.link.needed', 'Confirmation needed')
            }
          />
          <ListRow
            title={`2. ${hosts.find((host) => host.id === secondHostUUID)?.label}`}
            description={t('native.hosts.link.separately', 'Confirm separately with Face ID')}
          />
          <Button
            variant="primary"
            onPress={onConfirm}
            disabled={
              !hosts.some((host) => host.id === firstHostUUID) ||
              !hosts.some((host) => host.id === secondHostUUID) ||
              firstHostUUID === secondHostUUID
            }
          >
            {t('native.hosts.link.confirmWith', 'Confirm {host} with Face ID', {
              host: String(
                hosts.find((host) => host.id === (phase === 'confirm' ? secondHostUUID : firstHostUUID))?.label,
              ),
            })}
          </Button>
        </>
      )}
      {phase !== 'linked' ? (
        <Button variant="ghost" onPress={onCancel}>
          {t('native.common.cancel', 'Cancel')}
        </Button>
      ) : null}

      <Text style={styles.meta}>
        {t(
          'native.hosts.link.secretsNote',
          'Only public link details pass through this phone. Link secrets stay on your hosts.',
        )}
      </Text>
    </>
  );
}

export function AddHostView({ children }: { children: ReactNode }) {
  const t = useT();
  return (
    <>
      <Text style={styles.body}>
        {t('native.hosts.add.body', "Scan another computer's code or paste its pairing link.")}
      </Text>
      <Text style={styles.meta}>
        {t('native.hosts.add.note', "Pairing trusts this host's plugin code. It does not link your hosts.")}
      </Text>
      {children}
    </>
  );
}

export function HostConfirmationView({
  kind,
  label,
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  kind: 'forget' | 'unlink';
  label: string;
  busy?: boolean;
  error?: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  return (
    <View style={styles.confirmation}>
      <Text style={styles.heading}>
        {kind === 'forget'
          ? t('native.hosts.confirm.forgetTitle', 'Forget {host}?', { host: label })
          : t('native.hosts.confirm.unlinkTitle', 'Unlink these hosts?')}
      </Text>
      <Text style={styles.body}>
        {kind === 'forget'
          ? t(
              'native.hosts.confirm.forgetBody',
              'This phone forgets {host} now. {host} removes this phone the next time you pair it. This does not remove it from your account. Its links stay in place.',
              { host: label },
            )
          : t(
              'native.hosts.confirm.unlinkBody',
              'Stop peer delivery between {hosts}. Queued deliveries are revoked. Both hosts stay paired with this phone.',
              { hosts: label },
            )}
      </Text>
      {error ? (
        <Text style={styles.error} accessibilityRole="alert">
          {error}
        </Text>
      ) : null}
      <Button variant="danger" loading={busy} disabled={busy} onPress={onConfirm}>
        {kind === 'forget'
          ? t('native.hosts.confirm.forget', 'Forget host')
          : t('native.hosts.confirm.unlink', 'Confirm unlink with Face ID')}
      </Button>
      <Button variant="outline" onPress={onCancel}>
        {t('native.common.cancel', 'Cancel')}
      </Button>
    </View>
  );
}

export function ComputerDetailView({
  label,
  status,
  owner,
  lastSeen,
  linkedAt,
  sessions,
  canRemove,
  renameError,
  renameBusy,
  renameSaved,
  onRename,
  onRemove,
  onForget,
}: {
  label: string;
  status: string;
  owner?: string;
  lastSeen?: string;
  linkedAt?: string;
  sessions: number;
  canRemove: boolean;
  renameError?: string;
  renameBusy?: boolean;
  renameSaved?: boolean;
  onRename?: (name: string) => void | boolean | Promise<void | boolean>;
  onRemove: () => void;
  onForget: () => void;
}) {
  const t = useT();
  const [name, setName] = useState(label);
  const [saving, setSaving] = useState(false);
  const [saved, setSaved] = useState(false);
  const trimmed = name.trim();
  const busy = renameBusy ?? saving;
  const showSaved = (renameSaved ?? saved) && !renameError && !busy;
  const saveName = async () => {
    if (!onRename || !trimmed || trimmed === label || busy) return;
    setSaving(true);
    setSaved(false);
    try {
      if ((await onRename(trimmed)) !== false) setSaved(true);
    } finally {
      setSaving(false);
    }
  };
  return (
    <View style={styles.confirmation}>
      <Text style={styles.heading}>{label}</Text>
      <Badge>{status}</Badge>
      {lastSeen ? (
        <Text style={styles.meta}>{t('native.hosts.detail.lastSeen', 'Last seen {when}', { when: lastSeen })}</Text>
      ) : null}
      <Panel style={styles.group}>
        <ListRow
          title={t('native.hosts.detail.owner', 'Owner')}
          description={owner ?? t('native.hosts.detail.notLinked', 'Not linked to an account')}
        />
        {linkedAt ? <ListRow title={t('native.hosts.detail.linked', 'Linked')} description={linkedAt} /> : null}
        <ListRow title={t('native.hosts.detail.sessions', 'Sessions')} description={String(sessions)} />
      </Panel>
      {onRename ? (
        <>
          <Label>{t('native.hosts.detail.nameOnPhone', 'Name on this phone')}</Label>
          <Input
            accessibilityLabel={t('native.hosts.detail.computerName', 'Computer name')}
            value={name}
            onChangeText={(value) => {
              setName(value);
              setSaved(false);
            }}
            disabled={busy}
            maxLength={64}
          />
          {renameError ? (
            <Text style={styles.error} accessibilityRole="alert">
              {renameError}
            </Text>
          ) : null}
          {showSaved ? (
            <Text style={styles.saved} accessibilityLiveRegion="polite">
              {t('native.hosts.detail.saved', 'Saved')}
            </Text>
          ) : null}
          <Button
            variant="outline"
            loading={busy}
            loadingLabel={t('native.hosts.detail.savingName', 'Saving…')}
            disabled={busy || !trimmed || trimmed === label}
            onPress={() => void saveName()}
          >
            {t('native.hosts.detail.saveName', 'Save name')}
          </Button>
        </>
      ) : null}
      {canRemove ? (
        <Button variant="danger-outline" onPress={onRemove}>
          {t('native.hosts.detail.remove', 'Remove from account')}
        </Button>
      ) : null}
      <Button variant="outline" onPress={onForget}>
        {t('native.hosts.detail.forget', 'Forget on this phone')}
      </Button>
      <Text style={styles.meta}>
        {t('native.hosts.detail.keepsFiles', 'Your computer keeps its files and sessions.')}
      </Text>
    </View>
  );
}

export function ComputerRemovalView({
  label,
  phase = 'confirm',
  pendingQuorum = false,
  busy,
  error,
  onConfirm,
  onCancel,
}: {
  label: string;
  phase?: 'confirm' | 'forgotten';
  pendingQuorum?: boolean;
  busy?: boolean;
  error?: string;
  onConfirm: () => void;
  onCancel: () => void;
}) {
  const t = useT();
  return (
    <View style={styles.confirmation}>
      <Text style={styles.heading}>
        {phase === 'forgotten'
          ? t('native.hosts.removal.forgottenTitle', '{host} forgotten', { host: label })
          : t('native.hosts.removal.title', 'Remove {host} from your account?', { host: label })}
      </Text>
      {phase === 'forgotten' ? (
        <>
          <Text style={styles.body}>
            {t(
              'native.hosts.removal.forgottenBody',
              'Removed from your account and forgotten on this phone. Your computer keeps its files and sessions.',
            )}
          </Text>
          {pendingQuorum ? (
            <InfoStrip message={t('native.hosts.removal.quorum', 'Coordination resumes when another computer joins')} />
          ) : null}
          <Button variant="primary" onPress={onCancel}>
            {t('native.common.done', 'Done')}
          </Button>
        </>
      ) : (
        <>
          <Text style={styles.body}>
            {t(
              'native.hosts.removal.body',
              'This computer loses account access and leaves your networks. This phone clears its pairing, cached sessions and plugins. Files and sessions on the computer stay.',
            )}
          </Text>
          <Text style={styles.meta}>
            {t('native.hosts.removal.propagation', 'Changes reach your other devices within a few minutes.')}
          </Text>
          <Text style={styles.meta}>
            {t(
              'native.hosts.removal.faceId',
              'Confirm with Face ID using this phone’s account key. The computer can be offline.',
            )}
          </Text>
          {error ? (
            <Text style={styles.error} accessibilityRole="alert">
              {error}
            </Text>
          ) : null}
          <Button variant="danger" loading={busy} disabled={busy} onPress={onConfirm}>
            {t('native.hosts.removal.confirm', 'Remove with Face ID')}
          </Button>
          <Button variant="outline" disabled={busy} onPress={onCancel}>
            {t('native.common.cancel', 'Cancel')}
          </Button>
        </>
      )}
    </View>
  );
}

const styles = StyleSheet.create((theme) => {
  const text = (size: 'sm' | 'base' | 'lg' | '3xl', color: string) => ({
    fontFamily: fontOf(theme.fontFamily.sans),
    fontSize: theme.fontSize[size],
    lineHeight: theme.lineHeight[size],
    color,
  });
  return {
    confirmation: { gap: theme.spacing(4) },
    heading: { ...text('lg', theme.colors.hi), fontWeight: theme.fontWeight.semibold },
    body: text('base', theme.colors.text),
    error: text('sm', theme.colors.red),
    saved: text('sm', theme.colors.green),
    meta: text('sm', theme.colors.dim),
    details: { gap: theme.spacing(1) },
    group: { padding: theme.spacing(4), gap: theme.spacing(3) },
    hosts: { padding: 0 },
  };
});
