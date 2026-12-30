import { useT } from '@agimon-ai/po-core/web';
import { Button, CopyButton, Panel } from '@agimon-ai/po-web-components';
import { useEffect, useRef, useState } from 'react';

import type { CloudSignInError } from '../lib/cloudPageStore';

export interface CloudSignInCardProps {
  /** Set while the browser holds the sign-in: the code its page should show, and that page. */
  pending?: { code: string; url: string; expiresAt?: number };
  /** Desktop is opening the browser for a new sign-in. */
  starting: boolean;
  artwork?: boolean;
  now?: number;
  signInError?: CloudSignInError;
  /** Po could not read the sign-in at all; Try again reads it again. */
  statusFailed?: boolean;
  cardError?: 'browser' | 'cancel';
  cancelling?: boolean;
  reopening?: boolean;
  onSignIn: () => void;
  onReopen: () => void;
  onCancel: () => void;
  onRetryStatus: () => void;
}

function Countdown({ expiresAt, now }: { expiresAt: number; now?: number }) {
  const t = useT();
  const [clock, setClock] = useState(() => now ?? Date.now());
  const seconds = Math.max(0, Math.ceil((expiresAt - clock) / 1000));
  const running = seconds > 0 && now === undefined;
  useEffect(() => {
    if (!running) return;
    const timer = setInterval(() => setClock(Date.now()), 1000);
    return () => clearInterval(timer);
  }, [running]);
  return (
    <p role="timer" data-testid="cloud-sign-in-expiry" className="text-sm text-po-dim">
      {seconds
        ? t('web.cloud.signIn.remaining', 'Code expires in {time}', {
            time: Math.floor(seconds / 60) + ':' + String(seconds % 60).padStart(2, '0'),
          })
        : t('web.cloud.signIn.expired', 'That code expired.')}
    </p>
  );
}

const ALERT = 'rounded-md border border-po-edge-red bg-po-tint-red px-3 py-2 text-sm text-po-text';

/** Sign in with Po. The browser does the signing in; Desktop holds the session; this card shows the code and waits. */
export function CloudSignInCard({
  pending,
  starting,
  artwork = true,
  now,
  signInError,
  statusFailed = false,
  cardError,
  cancelling = false,
  reopening = false,
  onSignIn,
  onReopen,
  onCancel,
  onRetryStatus,
}: CloudSignInCardProps) {
  const t = useT();
  const [visible, setVisible] = useState(artwork);
  const heading = useRef<HTMLHeadingElement>(null);
  const card = pending ? 'waiting' : statusFailed ? 'statusFailed' : (signInError ?? 'signedOut');
  const shown = useRef(card);
  // Each new card takes focus, so a screen reader hears the change; the first one leaves focus where it was.
  useEffect(() => {
    if (shown.current === card) return;
    shown.current = card;
    heading.current?.focus();
  }, [card]);

  const line = statusFailed
    ? { alert: true, text: t('web.cloud.signIn.statusFailed', "Po couldn't check your sign-in.") }
    : signInError === 'denied'
      ? { alert: false, text: t('web.cloud.signIn.denied', 'Sign-in was turned down in the browser.') }
      : signInError === 'expired'
        ? { alert: false, text: t('web.cloud.signIn.expired', 'That code expired.') }
        : signInError === 'noTeam'
          ? {
              alert: false,
              text: t(
                'web.cloud.signIn.noTeam',
                'Your account has no Po Cloud team yet. Open Po Cloud in your browser to set one up.',
              ),
            }
          : signInError === 'notConfigured'
            ? {
                alert: false,
                text: t('web.cloud.signIn.notConfigured', "Po Cloud sign-in isn't set up in this build of Po."),
              }
            : signInError === 'failed'
              ? { alert: true, text: t('web.cloud.signIn.failed', "Sign-in didn't finish.") }
              : undefined;
  const cardLine =
    cardError === 'browser'
      ? t(
          'web.cloud.signIn.browserFailed',
          "Po couldn't open your browser. Copy the link below and check that the codes match.",
        )
      : cardError === 'cancel'
        ? t('web.cloud.signIn.cancelFailed', "Po couldn't cancel sign-in.")
        : undefined;
  const submit = statusFailed
    ? { label: t('web.cloud.signIn.retry', 'Try again'), onClick: onRetryStatus }
    : signInError === 'notConfigured'
      ? undefined
      : {
          label:
            signInError === 'expired'
              ? t('web.cloud.signIn.newCode', 'Get a new code')
              : signInError === 'failed'
                ? t('web.cloud.signIn.retry', 'Try again')
                : t('web.cloud.signIn.submit', 'Sign in with Po'),
          onClick: onSignIn,
        };

  return (
    <Panel asChild className="flex w-full max-w-xl min-w-0 flex-col gap-4 p-5">
      <section data-testid="cloud-sign-in" aria-labelledby="cloud-sign-in-title">
        <div className="flex items-center gap-4">
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <h2
              id="cloud-sign-in-title"
              ref={heading}
              tabIndex={-1}
              className="text-lg font-semibold text-po-hi outline-none"
            >
              {pending
                ? t('web.cloud.signIn.finishTitle', 'Finish in your browser')
                : t('web.cloud.signIn.title', 'Sign in to Po Cloud')}
            </h2>
            <p className="text-base text-po-text">
              {t(
                'web.cloud.signIn.scope',
                'This signs you in to Po Cloud. To connect to a computer, pair it separately.',
              )}
            </p>
          </div>
          {visible && (
            <img
              className="size-20 shrink-0 object-contain"
              alt=""
              src={new URL('../public/mascot/cta-sign-in.png?inline', import.meta.url).href}
              onError={() => setVisible(false)}
            />
          )}
        </div>
        {pending ? (
          <>
            {!cardError && !reopening && !cancelling && (
              <output className="break-words">
                {t('web.cloud.signIn.match', 'Po opened {host}. Check that the codes match.', {
                  host: new URL(pending.url).host,
                })}
              </output>
            )}
            {cardLine ? (
              <p role="alert" data-testid="cloud-sign-in-error" className={ALERT}>
                {cardLine}
              </p>
            ) : null}
            <div className="flex w-full items-center gap-2">
              <output
                data-testid="cloud-sign-in-code"
                className="min-w-0 flex-1 break-all rounded-lg bg-po-deep py-3 text-center font-mono text-3xl text-po-hi"
              >
                {pending.code}
              </output>
              <CopyButton text={pending.code} label={t('web.cloud.signIn.copyCode', 'Copy sign-in code')} />
            </div>
            <div className="flex w-full min-w-0 items-start gap-2">
              <code data-testid="cloud-sign-in-url" className="min-w-0 flex-1 break-all text-sm text-po-dim select-all">
                {pending.url}
              </code>
              <CopyButton text={pending.url} label={t('web.cloud.signIn.copyLink', 'Copy sign-in link')} />
            </div>
            {pending.expiresAt ? <Countdown key={pending.expiresAt} expiresAt={pending.expiresAt} now={now} /> : null}
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="outline" disabled={reopening} onClick={onReopen} data-testid="cloud-sign-in-reopen">
                {t('web.cloud.signIn.openAgain', 'Open browser again')}
              </Button>
              <Button variant="ghost" disabled={cancelling} onClick={onCancel} data-testid="cloud-sign-in-cancel">
                {cancelling
                  ? t('web.cloud.signIn.cancelling', 'Cancelling…')
                  : cardError === 'cancel'
                    ? t('web.cloud.signIn.retry', 'Try again')
                    : t('web.common.cancel', 'Cancel')}
              </Button>
            </div>
          </>
        ) : (
          <>
            {line ? (
              <p
                role={line.alert ? 'alert' : undefined}
                data-testid="cloud-sign-in-error"
                className={line.alert ? ALERT : 'text-sm text-po-dim'}
              >
                {line.text}
              </p>
            ) : null}
            {submit ? (
              <Button
                variant="primary"

                loading={starting}
                disabled={starting}
                onClick={submit.onClick}
                data-testid="cloud-sign-in-submit"
              >
                {starting ? t('web.cloud.signIn.starting', 'Opening your browser…') : submit.label}
              </Button>
            ) : null}
          </>
        )}
      </section>
    </Panel>
  );
}
