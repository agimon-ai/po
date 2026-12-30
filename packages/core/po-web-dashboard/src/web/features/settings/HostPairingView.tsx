import { useT } from '@agimon-ai/po-core/web';
import { Button, Input, Label, Spinner } from '@agimon-ai/po-web-components';
import { useState } from 'react';

export type PairingStage = 'signed-out' | 'sign-in' | 'code' | 'approval' | 'trust' | 'connected' | 'failure';

export interface HostPairingViewProps {
  stage: PairingStage;
  desktop?: boolean;
  label?: string;
  address?: string;
  email?: string;
  verificationCode?: string;
  signInUrl?: string;
  fingerprint?: string;
  error?: string;
  busy?: boolean;
  onSignIn?: () => void;
  onOpenSignIn?: () => void;
  onCancelSignIn?: () => void;
  onPair?: (code: string) => void;
  onTrust?: () => void;
  onOpen?: () => void;
}
export function HostPairingView({
  stage,
  desktop = false,
  label: labelProp,
  address,
  email,
  verificationCode,
  signInUrl,
  fingerprint,
  error,
  busy,
  onSignIn,
  onOpenSignIn,
  onCancelSignIn,
  onPair,
  onTrust,
  onOpen,
}: HostPairingViewProps) {
  const t = useT();
  const [copy, setCopy] = useState<'idle' | 'done' | 'failed'>('idle');
  const [code, setCode] = useState('');
  // Never fall back to sample data on a trust screen: missing values render as neutral placeholders.
  const label = labelProp || t('webDashboard.settings.pairing.thisHost', 'this host');
  return (
    <>
      {stage !== 'connected' && (
        <h2 className="mb-3 font-semibold text-po-hi">
          {stage === 'signed-out' || stage === 'sign-in'
            ? t('webDashboard.settings.pairing.stepAccount', 'Step 1: Sign in to your account')
            : t('webDashboard.settings.pairing.stepHost', 'Step 2: Pair this host')}
        </h2>
      )}
      <div className="flex flex-col gap-4 text-base wrap-anywhere text-po-text">
        {stage === 'signed-out' ? (
          <>
            <p>
              {t(
                'webDashboard.settings.pairing.signInFirst',
                'Sign in to {name} first. Its owner then approves access to the computer separately.',
                {
                  name: label,
                },
              )}
            </p>
            <Button variant="primary" disabled={busy} onClick={onSignIn}>
              {t('webDashboard.settings.pairing.signIn', 'Sign in')}
            </Button>
          </>
        ) : stage === 'sign-in' ? (
          <>
            <p>
              {t(
                'webDashboard.settings.pairing.checkCode',
                'Open {address} and check that it shows this code before allowing sign-in.',
                { address: address || label },
              )}
            </p>
            <output
              aria-label={t('webDashboard.settings.pairing.verificationCode', 'Sign-in verification code')}
              className="rounded-lg bg-po-deep p-4 text-center font-mono text-2xl text-po-hi"
            >
              {verificationCode || <Spinner className="mx-auto size-5" />}
            </output>
            <Button variant="primary" disabled={!verificationCode} onClick={onOpenSignIn}>
              {t('webDashboard.settings.pairing.openSignIn', 'Open sign-in page')}
            </Button>
            <output className="flex items-center gap-2 text-sm text-po-dim">
              <Spinner className="size-3.5" /> {t('webDashboard.settings.pairing.waitingSignIn', 'Waiting for sign-in')}
            </output>
            {onCancelSignIn ? (
              <Button variant="ghost" className="self-start" onClick={onCancelSignIn}>
                {t('webDashboard.settings.pairing.cancelSignIn', 'Cancel sign-in')}
              </Button>
            ) : null}
          </>
        ) : stage === 'code' || stage === 'failure' ? (
          <>
            {email ? <p>{t('webDashboard.settings.pairing.signedInAs', 'Signed in as {email}.', { email })}</p> : null}
            {stage === 'failure' ? (
              <p role="alert" className="text-po-red">
                {error ??
                  t('webDashboard.settings.pairing.expired', 'This pairing expired. Enter a new code from {name}.', {
                    name: label,
                  })}
              </p>
            ) : null}
            <div className="flex flex-col gap-2">
              <Label htmlFor={`pairing-code-${stage}`}>{t('webDashboard.settings.pairing.code', 'Pairing code')}</Label>
              <Input
                id={`pairing-code-${stage}`}
                value={code}
                onChange={(event) => setCode(event.target.value)}
                autoComplete="off"
                aria-describedby={`pairing-help-${stage}`}
              />
              <p id={`pairing-help-${stage}`} className="text-sm text-po-dim">
                {t(
                  'webDashboard.settings.pairing.codeHelp',
                  'Enter the code shown on {name}. Its owner will be asked to approve this device.',
                  {
                    name: label,
                  },
                )}
              </p>
            </div>
            <Button variant="primary" disabled={busy || !code.trim()} onClick={() => onPair?.(code)}>
              {t('webDashboard.settings.pairing.askApprove', 'Ask host to approve')}
            </Button>
          </>
        ) : stage === 'approval' ? (
          <>
            <output className="flex items-center gap-2 font-medium text-po-hi">
              <Spinner className="size-3.5" />{' '}
              {t('webDashboard.settings.pairing.waitingHost', 'Waiting for {name}', { name: label })}
            </output>
            <p>
              {t(
                'webDashboard.settings.pairing.approvalNeeded',
                'Someone at {name} needs to approve this device. Signing in has not granted computer access.',
                { name: label },
              )}
            </p>
            <p className="text-sm text-po-dim">
              {t('webDashboard.settings.pairing.othersStay', 'Your local sessions and other hosts stay connected.')}
            </p>
          </>
        ) : stage === 'trust' ? (
          <>
            <p>
              {t(
                'webDashboard.settings.pairing.compareFingerprint',
                'Compare this signing-key fingerprint with the one shown on {name} before continuing.',
                {
                  name: label,
                },
              )}
            </p>
            <p className="rounded-lg bg-po-deep p-3 font-mono text-sm leading-relaxed break-words text-po-hi">
              {fingerprint || t('webDashboard.settings.pairing.fingerprintLoading', 'Loading fingerprint...')}
            </p>
            <p className="text-sm text-po-dim">
              {t(
                'webDashboard.settings.pairing.trustNote',
                'Trusting this host permits its plugins to run in this cockpit.',
              )}
            </p>
            <Button variant="primary" disabled={busy || !fingerprint} onClick={onTrust}>
              {t('webDashboard.settings.pairing.trust', 'Trust and continue')}
            </Button>
          </>
        ) : (
          <>
            <p className="font-medium text-po-green">
              {t('webDashboard.settings.pairing.connected', '{name} is connected.', { name: label })}
            </p>
            <p>
              {t(
                'webDashboard.settings.pairing.privateNote',
                'Your sessions there are private until you share them. Private means hidden in Po, not isolated files or processes on this shared computer.',
              )}
            </p>
            <Button variant="primary" onClick={onOpen}>
              {t('webDashboard.settings.pairing.open', 'Open {name}', { name: label })}
            </Button>
          </>
        )}
        {error && stage !== 'failure' ? (
          <p role="alert" className="text-po-red">
            {error}
          </p>
        ) : null}
        <p className="text-sm text-po-dim">
          {desktop
            ? t('webDashboard.settings.pairing.desktopNote', 'Signing out keeps this computer paired.')
            : t(
                'webDashboard.settings.pairing.browserNote',
                'Account sign-in lasts until local Po restarts. Pairing stays separate.',
              )}
        </p>
      </div>
      {stage === 'sign-in' && signInUrl && (
        <>
          <Button
            className="mt-3 w-full"
            variant="outline"
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(signInUrl);
                setCopy('done');
              } catch {
                setCopy('failed');
              }
            }}
          >
            {t('webDashboard.settings.pairing.copyLink', 'Copy sign-in link')}
          </Button>
          {copy === 'done' && <p role="status">{t('webDashboard.settings.pairing.copied', 'Link copied')}</p>}
          {copy === 'failed' && (
            <p role="alert" className="wrap-anywhere select-all">
              {signInUrl}
            </p>
          )}
        </>
      )}
    </>
  );
}
