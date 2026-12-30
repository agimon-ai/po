import { t } from '@agimon-ai/po-core/native';
import {
  consumeAccountEvictions,
  discoverAccountComputer,
  readAccountRosters,
  readVisibleAccountHosts,
  pairedAccountHost,
  setAccountHostVisibility,
  type AccountHost,
  removeAccountHub,
} from '@agimon-ai/po-identity/account';
import { Sheet, SheetBody, SheetContent, fontOf } from '@agimon-ai/po-native-components';
import { useFocusEffect, useIsFocused, usePreventRemove } from '@react-navigation/native';
import { type ReactNode, useCallback, useEffect, useRef, useState } from 'react';
import { AppState, ScrollView, Text } from 'react-native';
import { KeyboardAwareScrollView } from 'react-native-keyboard-controller';
import { StyleSheet } from 'react-native-unistyles';

import * as deviceKey from '../../modules/po-device-key';
import { ConnectCard, type ConnectCardProps } from '../components/ConnectCard';
import { HostLinkConfirmationNeeded } from '../dataTypes/hostLinkErrors';
import {
  AccountHostsView,
  ComputerDetailView,
  ComputerRemovalView,
  AddHostView,
  HostConfirmationView,
  HostsView,
  LinkHostsView,
  type HostViewRecord,
} from '../screens/HostsView';
import { createAccountClient, loadLocalAccount, selectedIdentityIssuer } from '../services/accountClient';
import { hostDisplayName } from '../services/deviceTrust';
import { createHostLinkBroker, type HostLinks } from '../services/hostLinkBroker';
import { hostSnapshots } from '../services/hostSnapshots';
import type { HostRuntimes, HostRuntimeState } from './hostRuntimes';

const broker = createHostLinkBroker();
type Invite = Awaited<ReturnType<typeof broker.prepare>>;
const message = (error: unknown) =>
  error instanceof Error ? error.message : t('native.hostsRoute.requestFailed', 'The host request failed. Try again.');
export function computerStatus(status: HostRuntimeState['status']): string {
  if (status === 'connected') return t('native.hostsRoute.online', 'Online');
  if (status === 'connecting') return t('native.hostsRoute.connecting', 'Connecting');
  if (status === 'update_required') return t('native.hostsRoute.updateRequired', 'Needs update');
  return t('native.hostsRoute.offline', 'Offline');
}

export const hostViewRecords = (states: readonly HostRuntimeState[]): HostViewRecord[] =>
  states.map(({ host, status }) => ({
    id: host.id,
    label: hostDisplayName(host),
    origin: new URL(host.origin).host,
    status: computerStatus(status),
  }));

export function HostRoutePage({ children }: { children: ReactNode }) {
  return (
    <ScrollView keyboardShouldPersistTaps="handled" contentContainerStyle={styles.content}>
      {children}
    </ScrollView>
  );
}

export function AddHostRoute({
  connect,
  onLeave,
  finishing = false,
}: {
  connect: ConnectCardProps;
  onLeave: () => void;
  finishing?: boolean;
}) {
  const focused = useIsFocused();
  const locked = useRef(finishing);
  locked.current = finishing;
  usePreventRemove(finishing, () => {});
  useEffect(
    () => () => {
      if (!locked.current) onLeave();
    },
    [onLeave],
  );
  useEffect(() => {
    if (!focused && !finishing) onLeave();
  }, [focused, finishing, onLeave]);
  return (
    <KeyboardAwareScrollView
      enabled={focused}
      keyboardShouldPersistTaps="handled"
      contentContainerStyle={styles.content}
    >
      <AddHostView>
        <ConnectCard {...connect} cameraEnabled={focused} />
      </AddHostView>
    </KeyboardAwareScrollView>
  );
}

type Link = { id: string; label: string; status: string; phoneUUID: string; remotePeerHostId: string };
type Person = { issuer: string; subject: string };

/**
 * Forgets computers the account removed from another phone. The app runs this on open and on every
 * return to the foreground, whatever screen is showing, so a removal reaches every phone.
 */
export async function applyAccountEvictions(manager: HostRuntimes | undefined): Promise<void> {
  if (!manager) return;
  const issuer = await selectedIdentityIssuer();
  const record = await loadLocalAccount(issuer);
  if (!record?.trust) return;
  const owned = manager
    .snapshot()
    .filter(({ host }) => host.person?.issuer === record.issuer && host.person.subject === record.subject);
  if (!owned.length) return;
  const auth = await createAccountClient(issuer);
  if ((await auth.session())?.id !== record.subject) return;
  await consumeAccountEvictions(
    await readAccountRosters((path) => auth.request(path)),
    owned.map(({ host }) => host),
    (id) => manager.forget(id, false),
  );
}

/** Who owns a paired computer, in words. An account ID means nothing to the person reading it. */
export function computerOwner(owner: Person | undefined, account: Person | undefined): string | undefined {
  if (!owner) return undefined;
  return account && owner.issuer === account.issuer && owner.subject === account.subject
    ? t('native.hostsRoute.ownerYou', 'You')
    : t('native.hostsRoute.ownerOther', 'Another account');
}
export function HostsRoute({
  states,
  manager,
  onAdd,
  onLink,
  now = Date.now,
  initialDetail,
  onComputerDetail,
  onDone,
}: {
  states: readonly HostRuntimeState[];
  manager: () => HostRuntimes | undefined;
  onAdd: () => void;
  onLink: () => void;
  now?: () => number;
  initialDetail?: string;
  onComputerDetail?: (id: string) => void;
  onDone?: () => void;
}) {
  const hosts = hostViewRecords(states);
  const [links, setLinks] = useState<Link[]>([]);
  const [error, setError] = useState<string>();
  const [selection, setSelection] = useState<{ kind: 'forget' | 'unlink'; id: string; label: string }>();
  const [detail, setDetail] = useState<string | undefined>(initialDetail);
  const [removal, setRemoval] = useState<{
    id: string;
    label: string;
    phase: 'confirm' | 'forgotten';
    pendingQuorum?: boolean;
  }>();
  const [account, setAccount] = useState<Awaited<ReturnType<typeof loadLocalAccount>>>();
  const [accountHosts, setAccountHosts] = useState<AccountHost[]>([]);
  const [busy, setBusy] = useState(false);
  const [renameError, setRenameError] = useState<string>();
  const accountRead = useRef(0);
  const refreshAccount = useCallback(async () => {
    const revision = ++accountRead.current;
    const issuer = await selectedIdentityIssuer();
    const record = await loadLocalAccount(issuer);
    let visible: AccountHost[] = [];
    if (record) {
      const auth = await createAccountClient(issuer);
      if ((await auth.session())?.id === record.subject)
        visible = await readVisibleAccountHosts((path) => auth.request(path), record.subject);
    }
    if (revision !== accountRead.current) return;
    setAccount(record);
    setAccountHosts(visible);
    await applyAccountEvictions(manager());
  }, [manager]);
  useFocusEffect(
    useCallback(() => {
      const refresh = () => {
        void refreshAccount().catch((error: unknown) => setError(message(error)));
      };
      refresh();
      const subscription = AppState.addEventListener('change', (state) => {
        if (state === 'active') refresh();
      });
      return () => {
        accountRead.current++;
        subscription.remove();
      };
    }, [refreshAccount]),
  );
  const remove = () => {
    if (!removal || busy) return;
    setBusy(true);
    setError(undefined);
    void (async () => {
      const host = states.find(({ host }) => host.id === removal.id)?.host;
      const issuer = await selectedIdentityIssuer();
      const record = await loadLocalAccount(issuer);
      if (
        !host?.federationHostId ||
        !record?.trust ||
        host.person?.issuer !== record.issuer ||
        host.person.subject !== record.subject
      )
        throw new Error(
          t('native.hostsRoute.removeNotOwned', 'Only a computer claimed by your signed-in account can be removed.'),
        );
      const auth = await createAccountClient(issuer);
      if ((await auth.session())?.id !== record.subject)
        throw new Error(t('native.hostsRoute.removeSignIn', 'Sign in before removing this computer.'));
      const get = (path: string) => auth.request<unknown>(path);
      const computer = discoverAccountComputer(await readAccountRosters(get), host.federationHostId, record);
      const pending = await removeAccountHub(
        {
          keys: deviceKey,
          get,
          post: (path, body) => auth.request(path, body),
          now,
          purge: async () => {
            const active = manager();
            if (!active) throw new Error(t('native.hostsRoute.managerUnavailable', 'The host manager is unavailable.'));
            await active.forget(host.id, false);
          },
        },
        record,
        computer,
      );
      setDetail(undefined);
      setRemoval({ ...removal, phase: 'forgotten', pendingQuorum: pending === 'pending-quorum' });
    })()
      .catch((error: unknown) => setError(message(error)))
      .finally(() => setBusy(false));
  };
  const operation = useRef<AbortController | undefined>(undefined);
  const alive = useRef(true);
  useEffect(() => {
    alive.current = true;
    return () => {
      alive.current = false;
      operation.current?.abort();
    };
  }, []);
  const refresh = useCallback(
    (signal: AbortSignal) => {
      void (async () => {
        const records = new Map<string, HostLinks>();
        const errors = states.flatMap((state) =>
          state.linkError ? [`${new URL(state.host.origin).host}: ${state.linkError}`] : [],
        );
        await Promise.all(
          states
            .filter((state) => state.status === 'connected')
            .map(async ({ host }) => {
              try {
                records.set(host.id, await broker.links(host.id, signal));
              } catch (error) {
                if (!signal.aborted) errors.push(`${new URL(host.origin).host}: ${message(error)}`);
              }
            }),
        );
        if (signal.aborted) return;
        const result: Link[] = [];
        for (const [phoneUUID, record] of records)
          for (const peer of record.peers) {
            const other = [...records].find(([, remote]) => remote.hostId === peer.hostId);
            // Show each relationship once, but retain its explicit local owner and remote identity.
            if (other && result.some((link) => link.phoneUUID === other[0] && link.remotePeerHostId === record.hostId))
              continue;
            const owner = hosts.find((host) => host.id === phoneUUID)!;
            const label = other ? hosts.find((host) => host.id === other[0])!.label : new URL(peer.url).host;
            result.push({
              id: `${phoneUUID}/${peer.hostId}`,
              phoneUUID,
              remotePeerHostId: peer.hostId,
              label: `${owner.label} ↔ ${label}`,
              status: other?.[1].peers.some((peer) => peer.hostId === record.hostId)
                ? t('native.hosts.linkedStatus', 'Linked · Matching groups can communicate.')
                : t(
                    'native.hostsRoute.linkOneSided',
                    'Only one host reports this link. Refresh both hosts to confirm its status.',
                  ),
            });
          }
        setLinks(result);
        setError(errors.join('\n') || undefined);
      })();
    },
    [states],
  );
  useFocusEffect(
    useCallback(() => {
      const controller = new AbortController();
      refresh(controller.signal);
      return () => controller.abort();
    }, [refresh]),
  );
  useFocusEffect(useCallback(() => () => operation.current?.abort(), []));
  const detailMissing = detail !== undefined && !removal && !states.some(({ host }) => host.id === detail);
  const leftMissing = useRef(false);
  useEffect(() => {
    if (!detailMissing) {
      leftMissing.current = false;
      return;
    }
    if (busy || selection?.kind === 'forget' || leftMissing.current) return;
    leftMissing.current = true;
    onDone?.();
  }, [detailMissing, busy, selection, onDone]);
  const confirm = () => {
    if (!selection || operation.current) return;
    const controller = new AbortController();
    operation.current = controller;
    setBusy(true);
    setError(undefined);
    void (async () => {
      if (selection.kind === 'forget') {
        const active = manager();
        if (!active) throw new Error(t('native.hostsRoute.managerUnavailable', 'The host manager is unavailable.'));
        await active.forget(selection.id);
        setDetail(undefined);
        onDone?.();
      } else {
        const link = links.find((link) => link.id === selection.id);
        if (!link) throw new Error(t('native.hostsRoute.refreshLinks', 'Refresh host links before trying again.'));
        await broker.unlink(link.phoneUUID, link.remotePeerHostId, controller.signal);
      }
      if (!alive.current || controller.signal.aborted) return;
      setSelection(undefined);
      if (selection.kind === 'unlink') refresh(controller.signal);
    })()
      .catch((error: unknown) => {
        if (alive.current && !controller.signal.aborted) setError(message(error));
      })
      .finally(() => {
        if (operation.current === controller) operation.current = undefined;
        if (alive.current) setBusy(false);
      });
  };
  const cancel = () => {
    operation.current?.abort();
    setSelection(undefined);
    setError(undefined);
  };
  return (
    <>
      {!detail && !removal ? (
        <HostRoutePage>
          {error && !selection ? (
            <Text style={styles.error} accessibilityRole="alert">
              {error}
            </Text>
          ) : null}
          {account ? (
            <AccountHostsView
              hosts={accountHosts.map((host) => {
                const pairedId = pairedAccountHost(
                  host,
                  states.flatMap(({ host }) => ('signer' in host ? [host] : [])),
                );
                const paired = states.find(({ host }) => host.id === pairedId)?.host;
                return {
                  ...host,
                  label: paired?.displayName ?? host.label,
                  pairedId,
                  canShare:
                    host.canShare &&
                    !!paired &&
                    'signer' in paired &&
                    paired.person?.issuer === account.issuer &&
                    paired.person.subject === account.subject &&
                    paired.accountDeviceKeyId === account.deviceId,
                };
              })}
              busy={busy}
              onConnect={onAdd}
              onDetail={onComputerDetail ?? setDetail}
              onShare={(networkId, hostId, shared) => {
                if (busy) return;
                const host = accountHosts.find((host) => host.networkId === networkId && host.hostId === hostId);
                const pairedId =
                  host &&
                  pairedAccountHost(
                    host,
                    states.flatMap(({ host }) => ('signer' in host ? [host] : [])),
                  );
                const paired = states.find(({ host }) => host.id === pairedId)?.host;
                if (!host || !paired || !('signer' in paired)) return;
                setBusy(true);
                setError(undefined);
                void (async () => {
                  const auth = await createAccountClient(await selectedIdentityIssuer());
                  if (auth.issuer !== account.issuer || (await auth.session())?.id !== account.subject)
                    throw new Error(t('native.hostsRoute.sharingSignIn', 'Sign in again before changing sharing.'));
                  await setAccountHostVisibility(
                    {
                      keys: deviceKey,
                      put: (path, body) => auth.put(path, body),
                      now,
                      nonce: () => crypto.randomUUID(),
                    },
                    account,
                    host,
                    paired,
                    shared ? 'org' : 'member',
                  );
                  await refreshAccount();
                })()
                  .catch((error: unknown) => setError(message(error)))
                  .finally(() => setBusy(false));
              }}
            />
          ) : null}
          <HostsView
            hosts={hosts}
            onDetail={onComputerDetail ?? setDetail}
            links={links}
            onForget={(id) => setSelection({ kind: 'forget', id, label: hosts.find((host) => host.id === id)!.label })}
            onUnlink={(id) => setSelection({ kind: 'unlink', id, label: links.find((link) => link.id === id)!.label })}
            onAddHost={onAdd}
            onLinkHosts={onLink}
            canLink={states.filter((state) => state.status === 'connected').length >= 2}
          />
        </HostRoutePage>
      ) : null}
      {detail && !removal ? (
        <HostRoutePage>
          {(() => {
            const state = states.find(({ host }) => host.id === detail);
            if (!state) return null;
            const host = state.host;
            const yours =
              !!account && host.person?.issuer === account.issuer && host.person.subject === account.subject;
            return (
              <ComputerDetailView
                key={host.id}
                label={hosts.find((item) => item.id === detail)!.label}
                status={computerStatus(state.status)}
                owner={computerOwner(host.person, account)}
                sessions={hostSnapshots.open(host).read()?.sessions.length ?? 0}
                canRemove={!!host.federationHostId && yours}
                renameError={renameError}
                onRename={async (name) => {
                  setRenameError(undefined);
                  const active = manager();
                  if (!active) {
                    setRenameError(t('native.hostsRoute.managerUnavailable', 'The host manager is unavailable.'));
                    return false;
                  }
                  try {
                    await active.rename(host.id, name);
                    return true;
                  } catch (error: unknown) {
                    setRenameError(message(error));
                    return false;
                  }
                }}
                onRemove={() =>
                  setRemoval({ id: host.id, label: hosts.find((item) => item.id === detail)!.label, phase: 'confirm' })
                }
                onForget={() =>
                  setSelection({ kind: 'forget', id: host.id, label: hosts.find((item) => item.id === detail)!.label })
                }
              />
            );
          })()}
        </HostRoutePage>
      ) : null}
      <HostRoutePage>
        {removal ? (
          <ComputerRemovalView
            {...removal}
            busy={busy}
            error={error}
            onConfirm={remove}
            onCancel={() => {
              setRemoval(undefined);
              setError(undefined);
              if (removal.phase === 'forgotten') onDone?.();
            }}
          />
        ) : null}
      </HostRoutePage>
      <Sheet
        open={selection !== undefined}
        onOpenChange={(open) => {
          if (!open) cancel();
        }}
      >
        <SheetContent>
          <SheetBody>
            {selection ? (
              <HostConfirmationView {...selection} busy={busy} error={error} onConfirm={confirm} onCancel={cancel} />
            ) : null}
          </SheetBody>
        </SheetContent>
      </Sheet>
    </>
  );
}

export function LinkHostsRoute({ states, onDone }: { states: readonly HostRuntimeState[]; onDone: () => void }) {
  const hosts = hostViewRecords(states.filter((state) => state.status === 'connected'));
  const [first, setFirst] = useState(hosts[0]?.id ?? '');
  const [second, setSecond] = useState(hosts[1]?.id ?? '');
  const [phase, setPhase] = useState<'ready' | 'confirm' | 'loading' | 'linked' | 'error'>('ready');
  const [error, setError] = useState<string>();
  const invite = useRef<Invite | undefined>(undefined);
  const operation = useRef<AbortController | undefined>(undefined);
  const mounted = useRef(true);
  const reset = useCallback(() => {
    operation.current?.abort();
    if (invite.current) broker.discard(invite.current);
    invite.current = undefined;
  }, []);
  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      reset();
    };
  }, [reset]);
  useFocusEffect(
    useCallback(
      () => () => {
        reset();
        if (mounted.current) setPhase('ready');
      },
      [reset],
    ),
  );
  useEffect(() => {
    if (phase !== 'confirm' || !invite.current) return;
    const timer = setTimeout(
      () => {
        reset();
        setPhase('error');
        setError(
          t('native.hostsRoute.inviteExpired', 'The link invitation expired. Start again to confirm both hosts.'),
        );
      },
      Math.max(0, invite.current.expiresAt - Date.now()),
    );
    return () => clearTimeout(timer);
  }, [phase, reset]);
  const select = (id: string, firstHost: boolean) => {
    reset();
    setPhase('ready');
    setError(undefined);
    if (firstHost) setFirst(id);
    else setSecond(id);
  };
  const confirm = () => {
    if (
      operation.current ||
      first === second ||
      !hosts.some((host) => host.id === first) ||
      !hosts.some((host) => host.id === second)
    )
      return;
    const controller = new AbortController();
    operation.current = controller;
    const prepared = invite.current;
    invite.current = undefined;
    setError(undefined);
    setPhase('loading');
    const active = () => mounted.current && !controller.signal.aborted;
    void (async () => {
      if (prepared) {
        await broker.accept(prepared, controller.signal);
        if (active()) setPhase('linked');
      } else {
        const result = await broker.prepare(first, second, controller.signal);
        if (!active()) {
          broker.discard(result);
          return;
        }
        invite.current = result;
        setPhase('confirm');
      }
    })()
      .catch((error: unknown) => {
        if (!active()) return;
        if (prepared && error instanceof HostLinkConfirmationNeeded) {
          invite.current = prepared;
          setPhase('confirm');
          setError(
            t(
              'native.hostsRoute.faceIdDeclined',
              'Face ID was not approved on {host}. No link was completed. Confirm again when you are ready.',
              { host: hosts.find((host) => host.id === second)?.label ?? '' },
            ),
          );
          return;
        }
        // A failed accept may already have changed one host. Never claim no side effects or retry it blindly.
        setError(
          t(
            'native.hostsRoute.linkFailed',
            '{error} Refresh Hosts to check whether either host changed before trying again.',
            { error: message(error) },
          ),
        );
        setPhase('error');
      })
      .finally(() => {
        if (operation.current === controller) operation.current = undefined;
      });
  };
  return (
    <HostRoutePage>
      {hosts.length < 2 ? (
        <Text style={styles.body}>
          {t('native.hostsRoute.needTwo', 'Reconnect two paired hosts before linking them.')}
        </Text>
      ) : null}
      <LinkHostsView
        hosts={hosts}
        firstHostUUID={first}
        secondHostUUID={second}
        onFirstHost={(id) => select(id, true)}
        onSecondHost={(id) => select(id, false)}
        phase={phase}
        error={error}
        onConfirm={confirm}
        onCancel={() => {
          reset();
          onDone();
        }}
        onDone={onDone}
      />
    </HostRoutePage>
  );
}

const styles = StyleSheet.create((theme) => ({
  content: { padding: theme.spacing(4), gap: theme.spacing(3), paddingBottom: theme.spacing(8) },
  confirmation: { padding: theme.spacing(4), gap: theme.spacing(3) },
  body: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.text,
    fontSize: theme.fontSize.base,
    lineHeight: theme.lineHeight.base,
  },
  heading: {
    color: theme.colors.hi,
    fontSize: theme.fontSize.lg,
    lineHeight: theme.lineHeight.lg,
    fontWeight: theme.fontWeight.semibold,
  },
  meta: { color: theme.colors.dim, fontSize: theme.fontSize.sm, lineHeight: theme.lineHeight.sm },
  error: {
    fontFamily: fontOf(theme.fontFamily.sans),
    color: theme.colors.red,
    fontSize: theme.fontSize.sm,
    lineHeight: theme.lineHeight.sm,
  },
}));
