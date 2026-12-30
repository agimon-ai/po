import { useT } from '@agimon-ai/po-core/web';
import {
  Button,
  CopyButton,
  QrCode,
  SectionLabel,
  Spinner,
  Tabs,
  TabsList,
  TabsTrigger,
} from '@agimon-ai/po-web-components';
import { useStore } from '@tanstack/react-store';
import { type ReactNode, useEffect, useState } from 'react';

import { NATIVE_PAIRING_LINK_PREFIX } from '../../../types/remoteAccess';
import {
  addPasskey,
  choosePairTarget,
  deletePasskey,
  newPairingCode,
  pairRemoteConnection,
  type PairTarget,
  type PasskeyCredentialView,
  remoteAccessStore,
} from '../_lib/remoteAccessStore';
import type { RemoteRoute } from '../_lib/remoteApi';
import { activeTunnel } from '../_lib/remoteSummary';
import { PairedDeviceList } from './PairedDeviceList';
import { RevokeDeviceMenu } from './RevokeDeviceMenu';

function useRemainingSeconds(expiresAt?: string) {
  const [now, setNow] = useState(Date.now);
  const deadline = expiresAt ? Date.parse(expiresAt) : undefined;
  useEffect(() => {
    if (deadline === undefined || !Number.isFinite(deadline)) return;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const tick = () => {
      clearTimeout(timer);
      const current = Date.now();
      setNow(current);
      const left = deadline - current;
      if (left > 0) timer = setTimeout(tick, left % 1000 || 1000);
    };
    tick();
    window.addEventListener('focus', tick);
    return () => {
      clearTimeout(timer);
      window.removeEventListener('focus', tick);
    };
  }, [deadline]);
  if (deadline === undefined) return undefined;
  return Number.isFinite(deadline) ? Math.max(0, Math.ceil((deadline - now) / 1000)) : 0;
}

/** Registered passkeys, each removable behind one confirmed overflow action. */
export function PasskeyList({
  credentials,
  busy = false,
  onRemove,
}: {
  credentials: PasskeyCredentialView[];
  busy?: boolean;
  onRemove: (id: string) => Promise<void>;
}) {
  const t = useT();
  if (credentials.length === 0) return null;
  return (
    <ul className="flex flex-col gap-1.5" data-testid="remote-passkey-list">
      {credentials.map((credential) => (
        <li
          key={credential.id}
          data-testid={`remote-passkey-${credential.id}`}
          className="flex items-center justify-between gap-3 rounded border border-po-border px-2.5 py-1.5"
        >
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-base font-semibold text-po-hi">{credential.label}</span>
            <span className="truncate text-sm text-po-dim">
              {credential.lastUsedAt
                ? t('remote.ui.passkeyLastUsed', 'Added {added} · last used {used}', {
                    added: credential.createdAt.slice(0, 10),
                    used: credential.lastUsedAt.slice(0, 10),
                  })
                : t('remote.ui.passkeyAdded', 'Added {added}', { added: credential.createdAt.slice(0, 10) })}
            </span>
          </span>
          <RevokeDeviceMenu
            label={credential.label}
            busy={busy}
            testId={`remote-passkey-remove-${credential.id}`}
            onConfirm={() => onRemove(credential.id)}
            copy={{
              action: t('remote.ui.removePasskey', 'Remove passkey'),
              title: t('remote.ui.removePasskeyFor', 'Remove the passkey {name}?', { name: credential.label }),
              warning: t('remote.ui.removePasskeyWarning', 'That device will need a pairing code again to sign in.'),
              keep: t('remote.ui.keepPasskey', 'Keep passkey'),
            }}
          />
        </li>
      ))}
    </ul>
  );
}

/** The QR credential, a short manual code, and the direct address. */
export function RemoteAccessPairing({ route }: { route?: RemoteRoute }) {
  const t = useT();
  const state = useStore(remoteAccessStore);
  const relay = route === 'relay';
  // ponytail: no automatic re-mint. Each mint replaces the host's one live code, so two open views would cancel each other.
  const seconds = useRemainingSeconds(state.pairEnded ? undefined : state.pairExpiresAt);
  const notice = state.pairEnded ?? (seconds === 0 ? 'expired' : undefined);
  if (!notice && (!state.pairUrl || !state.pairCode || !state.pairFingerprint)) return state.busy ? <Spinner /> : null;
  // Tailcat and local network HTTPS are reachable only from the Po app, so a browser code would be a dead end.
  const nativeOnly =
    state.view?.transport === 'lan' ||
    (state.view?.transport === 'tunnel' && activeTunnel(state.view).kind === 'tailcat');
  // The Tailcat link carries a private dial address: copyable, never printed.
  const secretLink = !relay && state.view?.transport === 'tunnel' && activeTunnel(state.view).kind === 'tailcat';
  const target = relay || nativeOnly ? 'native' : (state.pairTarget ?? 'native');
  return (
    <>
      <PairingSheet
        target={target}
        onTarget={choosePairTarget}
        nativeOnly={relay || nativeOnly}
        relay={relay}
        secretLink={secretLink}
        link={state.pairUrl ?? ''}
        code={state.pairCode}
        fingerprint={state.pairFingerprint}
        revision={state.pairRevision}
        seconds={seconds}
        notice={notice}
        busy={state.busy}
        onNew={() => void (route ? pairRemoteConnection(route) : newPairingCode())}
        passkeys={
          state.passkeys?.supported === true ? (
            <div className="flex w-full flex-col gap-1.5 border-t border-po-border pt-3">
              <SectionLabel>{t('remote.ui.passkeys', 'passkeys')}</SectionLabel>
              <p className="text-sm text-po-dim">
                {state.passkeys.count === 0
                  ? t(
                      'remote.ui.addOneOnTheDeviceYouJustPairedAndItWillNotNeedTheCodeAgain',
                      'Add one on the device you just paired and it will not need the code again.',
                    )
                  : t(
                      'remote.ui.registeredPasskeys',
                      '{count} registered. A paired device signs in with a gesture instead of a code.',
                      { count: state.passkeys.count },
                    )}
              </p>
              <PasskeyList credentials={state.passkeys.credentials} busy={state.busy} onRemove={deletePasskey} />
              <Button variant="outline" size="sm" data-testid="remote-add-passkey" onClick={() => void addPasskey()}>
                {t('remote.ui.addAPasskeyForThisDevice', 'Add a passkey for this device')}
              </Button>
            </div>
          ) : state.passkeys?.reason === undefined ? null : (
            <p data-testid="remote-passkey-unavailable" className="w-full text-sm text-po-dim">
              {state.passkeys.reason}
            </p>
          )
        }
      />
      <PairedDeviceList route={route} />
    </>
  );
}

export function PairingSheet({
  target,
  onTarget,
  nativeOnly,
  relay,
  secretLink,
  link,
  code,
  fingerprint,
  revision,
  seconds,
  notice,
  busy,
  onNew,
  passkeys,
  copied,
}: {
  target: PairTarget;
  onTarget: (target: PairTarget) => void;
  nativeOnly?: boolean;
  relay?: boolean;
  secretLink?: boolean;
  link: string;
  code?: string;
  fingerprint?: string;
  revision?: number;
  seconds?: number;
  notice?: 'expired' | 'claimed' | 'replaced' | 'invalidated';
  busy?: boolean;
  onNew?: () => void;
  passkeys?: ReactNode;
  copied?: boolean;
}) {
  const t = useT();
  const native = target === 'native';
  const notices = {
    expired: t('remote.ui.expiredTitle', 'Code expired'),
    claimed: t('remote.ui.codeClaimed', 'Code claimed. Check the pairing request.'),
    replaced: t('remote.ui.codeReplaced', 'Replaced by a newer code'),
    invalidated: t('remote.ui.codeInvalidated', 'Code no longer valid'),
  };
  const security = (
    <div className="flex flex-col gap-1 text-sm text-po-dim">
      {t('remote.ui.signingKeyFingerprint', 'Signing-key fingerprint')}
      <code data-testid="remote-signing-fingerprint" className="break-all text-po-text">
        {fingerprint?.match(/.{1,8}/gu)?.join(' ')}
      </code>
      {!native &&
        t(
          'remote.ui.compareThisOnThePhoneWhenEnteringTheManualCode',
          'Compare this on the phone when entering the manual code. ',
        )}
      {t('remote.ui.bundleVersion', 'Bundle revision {revision}.', { revision: String(revision) })}
    </div>
  );
  return (
    <div className="flex w-full min-w-0 flex-col items-center gap-3">
      {notice ? (
        <p role="status" data-testid={notice === 'expired' ? 'remote-pair-expired' : undefined}>
          {notices[notice]}
        </p>
      ) : (
        <>
          {nativeOnly ? null : (
            <Tabs value={target} onValueChange={(value) => onTarget(value as PairTarget)}>
              <TabsList aria-label={t('remote.ui.pairWith', 'Pair with')}>
                <TabsTrigger value="native" data-testid="remote-pair-target-native">
                  {t('remote.ui.poApp', 'Po app')}
                </TabsTrigger>
                <TabsTrigger value="web" data-testid="remote-pair-target-web">
                  {t('remote.ui.browser', 'Browser')}
                </TabsTrigger>
              </TabsList>
            </Tabs>
          )}
          <p className="text-center text-sm text-po-dim">
            {relay
              ? t(
                  'remote.ui.scanOrPasteThisLinkInThePoAppADeviceAlreadyTrustedByThisComputerCanUseItsExistingKey',
                  'Scan or paste this link in the Po app. A device already trusted by this computer can use its existing key.',
                )
              : native
                ? t('remote.ui.scanApp', 'Scan with your phone camera or inside the Po app.')
                : t('remote.ui.scanBrowser', 'Scan with your phone camera to open Po in the browser.')}
          </p>
          <QrCode
            value={native ? NATIVE_PAIRING_LINK_PREFIX + encodeURIComponent(link) : link}
            size={288}
            className="h-auto max-w-full"
            label={t('remote.ui.scanToPairThisDevice', 'Scan to pair this device')}
          />
          {seconds !== undefined && (
            <p className="text-sm tabular-nums">
              {t('remote.ui.expiresInTime', 'Expires in {time}', {
                time: String(Math.floor(seconds / 60)) + ':' + String(seconds % 60).padStart(2, '0'),
              })}
            </p>
          )}
          {secretLink ? (
            <p data-testid="remote-pair-secret-note" className="text-center text-sm text-po-dim">
              {t(
                'remote.ui.thisCodeContainsAPrivateAddressDoNotShareScreenshots',
                'This code contains a private address. Do not share screenshots.',
              )}
            </p>
          ) : null}
          {!native && (
            <div className="text-center">
              <p className="text-sm text-po-dim">
                {t('remote.ui.orEnterThisPairingCode', 'Or enter this pairing code')}
              </p>
              <code data-testid="remote-pair-code" className="text-lg tracking-widest">
                {code}
              </code>
            </div>
          )}
          <div data-testid="remote-pair-copy-link" className="flex w-full items-center gap-2 rounded-lg bg-po-deep p-2">
            {secretLink ? (
              t('remote.ui.copyPairingLink', 'Copy pairing link')
            ) : (
              <code data-testid="remote-pair-url" className="min-w-0 flex-1 break-all text-sm">
                {link}
              </code>
            )}
            <CopyButton text={link} label={t('remote.ui.copyPairingLink', 'Copy pairing link')} />
          </div>
          {copied && (
            <p role="status" className="text-sm text-po-green">
              {t('remote.ui.linkCopied', 'Link copied')}
            </p>
          )}
          {native ? (
            <details className="w-full text-sm">
              <summary className="cursor-pointer">{t('remote.ui.securityDetails', 'Security details')}</summary>
              {security}
            </details>
          ) : (
            security
          )}
          {!native && passkeys}
        </>
      )}
      {notice !== 'claimed' && (
        <Button variant={notice ? 'primary' : 'ghost'} data-testid="remote-new-code" disabled={busy} onClick={onNew}>
          {t('remote.ui.showANewCode', 'Show a new code')}
        </Button>
      )}
    </div>
  );
}
