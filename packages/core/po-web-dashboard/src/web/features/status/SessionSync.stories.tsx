import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { Badge, Button, Panel } from '@agimon-ai/po-web-components';
import { type CSSProperties, useState } from 'react';

const meta = { title: 'Web/SessionSync', tags: ['style-system', 'mockup'] };
export default meta;

const states = {
  live: ['Live', 'All changes synced.'],
  renew: ['Sign in again', 'Your sign-in expired (4401). Reconnect as Alex Chen to check delivery.'],
  held: ['View only', 'Your access changed. Sending is locked. This draft will never send automatically.'],
  revoked: ['Access revoked', 'Reconnection stopped (4403). Queued messages were removed from this device.'],
  receipt: [
    'Checking delivery',
    'The connection dropped before we could confirm delivery. Check before sending again.',
  ],
  delivered: ['Delivered', 'Received at 09:42. No duplicate was sent.'],
} as const;
function Sync({ initial }: { initial: keyof typeof states }) {
  const [state, setState] = useState(initial);
  const [draft, setDraft] = useState('We can start the rollout on Tuesday.');
  const [confirm, setConfirm] = useState(false);
  const [notice, setNotice] = useState('');
  const [title, description] = states[state];
  const terminal = state === 'revoked';
  const ready = state === 'live' || state === 'delivered';
  return (
    <>
      <p className="text-po-dim">{terminal ? 'Connection status' : 'Acme Cloud / Launch / Launch checklist'}</p>
      <Panel className="grid justify-items-start gap-3 p-5">
        <Badge tone={terminal ? 'red' : ready ? 'green' : 'yellow'}>{title}</Badge>
        <p role="status">{description}</p>
        {state === 'renew' && (
          <Button variant="primary" className="min-h-11" onClick={() => setState('receipt')}>
            Sign in again
          </Button>
        )}
        {state === 'receipt' && (
          <Button variant="primary" className="min-h-11" onClick={() => setState('delivered')}>
            Check delivery
          </Button>
        )}
        {state === 'live' && <p>Priya Nair · Can we confirm the rollout date?</p>}
      </Panel>
      {state === 'held' && (
        <>
          <Panel className="grid gap-3 p-4">
            <h2 className="font-semibold text-po-hi">{draft ? 'Held in outbox' : 'Outbox empty'}</h2>
            {draft && (
              <>
                <p>{draft}</p>
                {confirm ? (
                  <>
                    <p>Discard this draft? You can’t undo this.</p>
                    <div className="flex gap-2">
                      <Button className="min-h-11" variant="outline" onClick={() => setConfirm(false)}>
                        Keep draft
                      </Button>
                      <Button
                        className="min-h-11"
                        variant="danger-outline"
                        onClick={() => {
                          setDraft('');
                          setNotice('Draft discarded');
                        }}
                      >
                        Discard draft
                      </Button>
                    </div>
                  </>
                ) : (
                  <div className="flex gap-2">
                    <Button
                      className="min-h-11"
                      variant="primary"
                      onClick={async () => {
                        try {
                          await navigator.clipboard.writeText(draft);
                          setNotice('Text copied');
                        } catch {
                          setNotice('Select the draft text to copy it manually.');
                        }
                      }}
                    >
                      Copy text
                    </Button>
                    <Button className="min-h-11" variant="outline" onClick={() => setConfirm(true)}>
                      Discard
                    </Button>
                  </div>
                )}
              </>
            )}
            <p role="status">{notice}</p>
          </Panel>
          <Button disabled className="min-h-11" variant="outline">
            Send unavailable · View only
          </Button>
        </>
      )}
    </>
  );
}
function candidate(content: import('react').ReactNode, dark = false) {
  return (
    <main
      data-theme={dark ? 'dark' : 'light'}
      style={themeCssVariables(builtinTheme(dark ? 'po-nord-dark' : 'po-one-light')!) as CSSProperties}
      className="min-h-screen w-screen bg-po-bg p-6 text-base text-po-text"
    >
      <div className="mx-auto grid max-w-3xl gap-4">{content}</div>
    </main>
  );
}

export const Playground = { render: () => candidate(<Sync initial="live" />, false) };
export const PlaygroundDark = { render: () => candidate(<Sync initial="live" />, true) };
export const SessionReauthentication = { render: () => candidate(<Sync initial="renew" />, false) };
export const SessionReauthenticationDark = { render: () => candidate(<Sync initial="renew" />, true) };
export const SessionViewOnlyOutbox = { render: () => candidate(<Sync initial="held" />, false) };
export const SessionViewOnlyOutboxDark = { render: () => candidate(<Sync initial="held" />, true) };
export const SessionAccessRevoked = { render: () => candidate(<Sync initial="revoked" />, false) };
export const SessionAccessRevokedDark = { render: () => candidate(<Sync initial="revoked" />, true) };
export const SessionReceiptRecovery = { render: () => candidate(<Sync initial="receipt" />, false) };
export const SessionReceiptRecoveryDark = { render: () => candidate(<Sync initial="receipt" />, true) };
