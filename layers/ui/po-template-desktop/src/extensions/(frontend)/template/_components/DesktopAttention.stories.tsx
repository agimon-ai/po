import { builtinTheme, themeCssVariables } from '@agimon-ai/po-theme';
import { ActivityIcon, Badge, Button, Input, RadioGroup, RadioGroupCard, Textarea } from '@agimon-ai/po-web-components';
import { useRef, useState } from 'react';

export const meta = { title: 'Templates/Desktop/Needs you', tags: ['style-system', 'mockup', 'web'] };
export default meta;

type Scene =
  | 'Playground'
  | 'QuestionAway'
  | 'Unanchored'
  | 'ApprovalPrompt'
  | 'DeferredApproval'
  | 'ChangedRevision'
  | 'Offline'
  | 'LongTranslation'
  | 'Settled';

function Question({ translated, onSend }: { translated: boolean; onSend: () => void }) {
  const [choice, choose] = useState('Other');
  const [custom, edit] = useState('Wollongong');
  const title = translated
    ? 'Welche Küstenstadt möchtest du für unseren gemeinsamen Wochenendausflug mit der Bahn besuchen?'
    : 'Which town should we visit?';
  return (
    <section className="space-y-3 rounded-xl border border-po-edge-magenta bg-po-tint-magenta p-3">
      <h3 className="font-semibold">{title}</h3>
      <RadioGroup aria-label={title} value={choice} onValueChange={choose} className="flex-row flex-wrap">
        {['Kiama', 'Newcastle', 'Other'].map((place) => (
          <RadioGroupCard key={place} className="min-h-11" value={place}>
            {translated && place === 'Other' ? 'Anderer Ort' : place}
          </RadioGroupCard>
        ))}
      </RadioGroup>
      {choice === 'Other' && (
        <Input
          className="min-h-11"
          aria-label="Another town"
          value={custom}
          onChange={(event) => edit(event.target.value)}
        />
      )}
      <label className="block">
        {translated ? 'Anmerkungen' : 'Notes'}
        <Textarea
          defaultValue={
            translated ? 'Bitte nur Direktverbindungen ohne Umsteigen berücksichtigen.' : 'Direct trains only, please.'
          }
        />
      </label>
      <Button variant="primary" className="min-h-11" disabled={choice === 'Other' && !custom.trim()} onClick={onSend}>
        {translated ? 'Antwort senden' : 'Send'}
      </Button>
    </section>
  );
}

// Tasks is the only saved widget. A watched session has its own passive count.
function DesktopAttention({ initial, dark }: { initial: Scene; dark: boolean }) {
  const [scene, show] = useState(initial);
  const [open, toggle] = useState(['QuestionAway', 'DeferredApproval', 'Unanchored'].includes(initial));
  const returning = useRef(false);
  function focusOnReturn(node: HTMLElement | null) {
    if (node && returning.current) {
      node.focus();
      returning.current = false;
    }
  }
  const changed = initial === 'ChangedRevision';
  const promptVisible = ['ApprovalPrompt', 'Offline', 'ChangedRevision'].includes(scene);
  const offline = scene === 'Offline';
  const waiting = scene !== 'Settled';
  const inline = scene === 'Playground' || scene === 'LongTranslation';
  function returnTo(next: Scene) {
    show(next);
    toggle(false);
    returning.current = next !== 'Settled';
  }
  const question = <Question translated={scene === 'LongTranslation'} onSend={() => returnTo('Settled')} />;
  const theme = builtinTheme(dark ? 'po-nord-dark' : 'po-one-light');
  return (
    <div
      style={theme ? { ...themeCssVariables(theme), colorScheme: dark ? 'dark' : 'light' } : undefined}
      className="flex h-screen w-screen flex-col gap-3 bg-po-bg p-3 text-base text-po-text"
    >
      <div className="flex min-h-0 flex-1 gap-3">
        <main
          data-away={open}
          className="rounded-2xl bg-po-panel p-4 shadow-sm ring-1 ring-po-border-soft flex min-w-0 flex-1 flex-col gap-4 overflow-auto data-[away=true]:hidden md:data-[away=true]:flex"
        >
          <h2 className="text-lg font-semibold">Weekend by train</h2>
          <div className="flex-1 space-y-3">
            <p className="ml-auto w-fit rounded-xl bg-po-rail px-3 py-2">Plan a day trip from Sydney.</p>
            <p>
              {inline
                ? 'Three coastal towns are within reach by train.'
                : 'I’ve mapped the harbour walk and found a lunch stop near the beach.'}
            </p>
            {inline && (
              <div tabIndex={-1} ref={focusOnReturn}>
                {question}
              </div>
            )}
            {!waiting && <output>No more decisions needed.</output>}
          </div>
          {promptVisible && (
            <section
              tabIndex={-1}
              ref={focusOnReturn}
              className="space-y-3 rounded-xl border border-po-edge-magenta bg-po-tint-magenta p-3"
            >
              {changed && <p className="font-medium text-po-magenta">Changed since review: Lee was added.</p>}
              <h3 className="font-semibold">Email the itinerary?</h3>
              <p>
                {changed ? 'Sam and Lee' : 'Sam'} will receive the route and meeting time. Sent mail cannot be recalled.
              </p>
              <blockquote className="rounded-lg bg-po-panel p-3">
                Saturday by the sea
                <br />
                Meet at Central at 9:10. Bring walking shoes for the harbour path.
              </blockquote>
              {offline && <output>Offline. Reconnect to approve or reject.</output>}
              <div className="flex flex-wrap gap-2">
                <Button className="min-h-11" variant="primary" disabled={offline} onClick={() => show('Settled')}>
                  Approve
                </Button>
                <Button className="min-h-11" disabled={offline} onClick={() => show('Settled')}>
                  Reject
                </Button>
                <Button className="min-h-11" variant="ghost" onClick={() => show('DeferredApproval')}>
                  Later
                </Button>
              </div>
            </section>
          )}
          <Input aria-label="Message Po" className="min-h-11 shrink-0" defaultValue="Can we stop for coffee?" />
        </main>
        <aside className="hidden w-52 space-y-3 lg:block" aria-label="Watched session">
          <div className="rounded-2xl bg-po-panel p-4 shadow-sm ring-1 ring-po-border-soft space-y-3">
            <h2 className="font-semibold">Household budget</h2>
            <Badge tone="magenta">1 waiting</Badge>
            <p>I’ve grouped the receipts by month.</p>
          </div>
        </aside>
        <aside
          data-open={open}
          className="hidden w-full space-y-3 overflow-auto p-1 data-[open=true]:block md:block md:w-80"
          aria-label="Activity"
        >
          <h2 className="flex items-center gap-2 font-semibold">
            Activity {waiting && <Badge tone="magenta">1 waiting</Badge>}
          </h2>
          {scene === 'QuestionAway' && (
            <section className="space-y-3 rounded-xl border border-po-edge-magenta bg-po-tint-magenta p-3">
              <h3>Which town should we visit?</h3>
              <Button className="min-h-11" onClick={() => returnTo('Playground')}>
                Return to question
              </Button>
            </section>
          )}
          {scene === 'Unanchored' && question}
          {scene === 'DeferredApproval' && (
            <section className="space-y-3 rounded-xl border border-po-edge-magenta bg-po-tint-magenta p-3">
              <h3>Email the itinerary to {changed ? 'Sam and Lee' : 'Sam'}?</h3>
              <Button
                className="min-h-11"
                onClick={() => returnTo(initial === 'Offline' ? 'Offline' : 'ApprovalPrompt')}
              >
                Review
              </Button>
            </section>
          )}
          <section className="rounded-2xl bg-po-panel p-4 shadow-sm ring-1 ring-po-border-soft space-y-2">
            <h3 className="font-semibold">Tasks</h3>
            <p>Compare train times</p>
            <p>Check weekend trackwork</p>
          </section>
        </aside>
      </div>
      <footer className="flex items-center justify-between rounded-xl bg-po-panel px-3 py-1">
        <strong>Weekend by train</strong>
        <Button variant="ghost" className="min-h-11 md:hidden" aria-expanded={open} onClick={() => toggle(!open)}>
          <ActivityIcon />
          {open ? 'Back' : 'Activity'} {waiting && <Badge tone="magenta">1 waiting</Badge>}
        </Button>
      </footer>
    </div>
  );
}

export const Playground = { render: () => <DesktopAttention initial="Playground" dark={false} /> };
export const PlaygroundDark = { render: () => <DesktopAttention initial="Playground" dark={true} /> };
export const QuestionAway = { render: () => <DesktopAttention initial="QuestionAway" dark={false} /> };
export const QuestionAwayDark = { render: () => <DesktopAttention initial="QuestionAway" dark={true} /> };
export const Unanchored = { render: () => <DesktopAttention initial="Unanchored" dark={false} /> };
export const UnanchoredDark = { render: () => <DesktopAttention initial="Unanchored" dark={true} /> };
export const ApprovalPrompt = { render: () => <DesktopAttention initial="ApprovalPrompt" dark={false} /> };
export const ApprovalPromptDark = { render: () => <DesktopAttention initial="ApprovalPrompt" dark={true} /> };
export const DeferredApproval = { render: () => <DesktopAttention initial="DeferredApproval" dark={false} /> };
export const DeferredApprovalDark = { render: () => <DesktopAttention initial="DeferredApproval" dark={true} /> };
export const ChangedRevision = { render: () => <DesktopAttention initial="ChangedRevision" dark={false} /> };
export const ChangedRevisionDark = { render: () => <DesktopAttention initial="ChangedRevision" dark={true} /> };
export const Offline = { render: () => <DesktopAttention initial="Offline" dark={false} /> };
export const OfflineDark = { render: () => <DesktopAttention initial="Offline" dark={true} /> };
export const LongTranslation = { render: () => <DesktopAttention initial="LongTranslation" dark={false} /> };
export const LongTranslationDark = { render: () => <DesktopAttention initial="LongTranslation" dark={true} /> };
export const Settled = { render: () => <DesktopAttention initial="Settled" dark={false} /> };
export const SettledDark = { render: () => <DesktopAttention initial="Settled" dark={true} /> };
