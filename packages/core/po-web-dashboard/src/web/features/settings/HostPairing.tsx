import { t as translate, useT } from '@agimon-ai/po-core/web';
import {
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
} from '@agimon-ai/po-web-components';
import { useEffect, useMemo, useRef, useState } from 'react';

import {
  createHostBrowserAccount,
  hostPairingStorageKey,
  isHostSignInUrl,
  pairHost,
  readHostPairing,
  type HostPairingGrant,
  type PairingAccount,
  selectedHostAccount,
  type DesktopPairingBridge,
  type PairingHost,
  type PairingRequest,
} from '../../lib/hostPairing';
import { connectPairedHost } from '../../lib/pairedHosts';
import { ACCOUNT_SETTINGS_SECTION } from '../../lib/settingsSections';
import { HostPairingView, type PairingStage } from './HostPairingView';

export { selectedHostAccount } from '../../lib/hostPairing';

export function openHostSignIn(host: PairingHost, url: string) {
  if (isHostSignInUrl(host, url)) window.open(url, '_blank', 'noopener,noreferrer');
}

export function HostPairing({
  host,
  request,
  onClose,
  onConnected,
}: {
  host: PairingHost;
  request?: PairingRequest;
  onClose: () => void;
  onConnected: (hostId: string) => void;
}) {
  const t = useT();
  const browser = useMemo(() => createHostBrowserAccount(host, request), [host, request]);
  const [account, setAccount] = useState<PairingAccount>();
  const [desktop, setDesktop] = useState(false);
  const [stage, setStage] = useState<PairingStage>('signed-out');
  const [email, setEmail] = useState('');
  const [pending, setPending] = useState<{ code: string; url: string }>();
  const [error, setError] = useState<string>();
  const [busy, setBusy] = useState(true);
  const [grant, setGrant] = useState<HostPairingGrant>();
  const attempt = useRef<AbortController | undefined>(undefined);
  const alive = useRef(false);
  useEffect(() => {
    alive.current = true;
    const controller = new AbortController();
    let selectedAccount: PairingAccount | undefined;
    attempt.current = controller;
    const desktopBridge = (window as Window & { poDesktop?: { cloud?: DesktopPairingBridge } }).poDesktop?.cloud;
    void selectedHostAccount(host, browser, desktopBridge)
      .then(async (selected) => {
        if (!alive.current || controller.signal.aborted) return;
        selectedAccount = selected.account;
        setDesktop(selected.desktop);
        setAccount(selected.account);
        const state = await selected.account.state();
        if (!alive.current || controller.signal.aborted) return;
        setEmail(state.account.email ?? '');
        if (state.pending && !isHostSignInUrl(host, state.pending.url))
          throw new Error(translate('webDashboard.settings.pairing.otherIssuer', 'Sign-in returned another issuer.'));
        setPending(state.pending);
        setStage(state.account.signedIn ? 'code' : state.pending ? 'sign-in' : 'signed-out');
        setError(state.error);
        const stored = readHostPairing(host, window.sessionStorage);
        if (stored) {
          await connectPairedHost(host, stored, controller.signal);
          if (alive.current && !controller.signal.aborted) {
            setGrant(stored);
            setStage('connected');
          }
        }
      })
      .catch((reason: unknown) => {
        if (alive.current && !controller.signal.aborted)
          setError(
            reason instanceof Error
              ? reason.message
              : translate('webDashboard.settings.pairing.signInUnavailable', 'Sign-in is unavailable.'),
          );
      })
      .finally(() => {
        if (alive.current && !controller.signal.aborted) setBusy(false);
      });
    return () => {
      alive.current = false;
      controller.abort();
      attempt.current?.abort();
      void selectedAccount?.cancel().catch(() => undefined);
    };
  }, [browser, host]);
  useEffect(() => {
    if (stage !== 'sign-in' || !account) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    const poll = async () => {
      try {
        const state = await account.state();
        if (stopped) return;
        if (state.error) throw new Error(state.error);
        if (state.account.signedIn) {
          setEmail(state.account.email ?? '');
          setStage('code');
          setPending(undefined);
          return;
        }
        if (!state.pending || state.pending.code !== pending?.code || state.pending.url !== pending.url)
          throw new Error(translate('webDashboard.settings.pairing.signInExpired', 'Sign-in expired. Try again.'));
        timer = setTimeout(() => void poll(), 1_000);
      } catch (reason) {
        if (!stopped) {
          setError(
            reason instanceof Error
              ? reason.message
              : translate('webDashboard.settings.pairing.signInFailed', 'Sign-in failed.'),
          );
          setStage('signed-out');
        }
      }
    };
    timer = setTimeout(() => void poll(), 1_000);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [stage, account, pending]);
  async function run(action: () => Promise<void>) {
    if (busy) return;
    setBusy(true);
    setError(undefined);
    try {
      await action();
    } catch (reason) {
      if (alive.current && !attempt.current?.signal.aborted)
        setError(
          reason instanceof Error
            ? reason.message
            : translate('webDashboard.settings.pairing.failed', 'Pairing failed. Try again.'),
        );
    } finally {
      if (alive.current) setBusy(false);
    }
  }
  function close() {
    attempt.current?.abort();
    // No remote request cancellation route exists; unapproved requests expire without granting access.
    void account?.cancel().catch(() => undefined);
    onClose();
  }
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close();
      }}
    >
      <DialogContent>
        <DialogHeader dismissible closeLabel={t('webDashboard.settings.pairing.closeLabel', 'Close pairing')}>
          <div className="flex min-w-0 flex-col gap-1">
            <DialogTitle>
              {t('webDashboard.settings.pairing.title', 'Connect to {name}', { name: host.label })}
            </DialogTitle>
            <DialogDescription>{new URL(host.origin).host}</DialogDescription>
          </div>
        </DialogHeader>
        <DialogBody>
          <HostPairingView
            key={pending?.code}
            stage={stage}
            signInUrl={pending?.url}
            desktop={desktop}
            label={host.label}
            address={new URL(host.origin).host}
            email={email}
            verificationCode={pending?.code}
            fingerprint={grant?.fingerprint.match(/.{1,8}/gu)?.join(' ')}
            error={error}
            busy={busy}
            onSignIn={() =>
              void run(async () => {
                if (!account) return;
                const value = await account.signIn();
                if (!alive.current || attempt.current?.signal.aborted) return;
                if (!isHostSignInUrl(host, value.url))
                  throw new Error(
                    translate('webDashboard.settings.pairing.otherIssuer', 'Sign-in returned another issuer.'),
                  );
                setPending(value);
                setStage('sign-in');
              })
            }
            onOpenSignIn={() => {
              if (pending) openHostSignIn(host, pending.url);
            }}
            onPair={(code) =>
              void run(async () => {
                if (!account) return;
                attempt.current?.abort();
                const controller = new AbortController();
                attempt.current = controller;
                try {
                  const value = await pairHost({
                    host,
                    code,
                    account,
                    request,
                    signal: controller.signal,
                    waiting: () => setStage('approval'),
                  });
                  if (!controller.signal.aborted && alive.current) {
                    setGrant(value);
                    setStage('trust');
                  }
                } catch (reason) {
                  if (!controller.signal.aborted && alive.current) setStage('failure');
                  throw reason;
                }
              })
            }
            onTrust={() =>
              void run(async () => {
                if (!grant) return;
                const controller = new AbortController();
                attempt.current = controller;
                await connectPairedHost(host, grant, controller.signal);
                if (!alive.current || controller.signal.aborted) return;
                try {
                  window.sessionStorage.setItem(hostPairingStorageKey(host), JSON.stringify(grant));
                } catch {
                  setError(
                    translate(
                      'webDashboard.settings.pairing.storageUnavailable',
                      'Pairing works for this page only because browser storage is unavailable.',
                    ),
                  );
                }
                setStage('connected');
              })
            }
            onOpen={() => {
              if (grant) onConnected(grant.hostId);
            }}
          />
        </DialogBody>
        <DialogFooter className="justify-end px-4 pb-4">
          {stage === 'sign-in' ? (
            <Button
              variant="ghost"
              onClick={() => {
                setPending(undefined);
                setStage('signed-out');
                void run(async () => {
                  await account?.cancel();
                });
              }}
            >
              {t('webDashboard.settings.pairing.cancelSignIn', 'Cancel sign-in')}
            </Button>
          ) : account && (email || (desktop && stage !== 'signed-out')) ? (
            <Button
              variant="ghost"
              disabled={busy}
              onClick={() =>
                void run(async () => {
                  if (desktop) {
                    close();
                    window.history.pushState(null, '', '/settings/' + ACCOUNT_SETTINGS_SECTION);
                    window.dispatchEvent(new Event('popstate'));
                    return;
                  }
                  await account.signOut();
                  setEmail('');
                  setStage('signed-out');
                })
              }
            >
              {desktop
                ? t('webDashboard.settings.pairing.accountSettings', 'Account settings')
                : t('webDashboard.settings.pairing.signOut', 'Sign out')}
            </Button>
          ) : null}
          <Button variant="ghost" onClick={close}>
            {t('webDashboard.settings.pairing.close', 'Close')}
          </Button>
        </DialogFooter>
      </DialogContent>
    </Dialog>
  );
}
