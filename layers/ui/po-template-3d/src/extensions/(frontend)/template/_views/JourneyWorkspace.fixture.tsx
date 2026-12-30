import { Button, Input } from '@agimon-ai/po-web-components';
import { crewPortrait } from '@agimon-ai/po-web-dashboard';
import { useContext, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import type { Conversation, Journey } from './Journey.fixture';
import { JourneyReview, JourneyTheme, useJourneyAttention } from './JourneyGlobal.fixture';
import { evidence, pointer, type RequestItem } from './JourneyGlobalState.fixture';

function Sheet({ journey, title, children }: { journey: Journey; title: string; children: ReactNode }) {
  const theme = useContext(JourneyTheme);
  const ref = useRef<HTMLDialogElement>(null);
  const { compact, width, height } = journey;
  useLayoutEffect(() => {
    const panel = ref.current!;
    const caller = document.activeElement;
    panel.showModal();
    return () => {
      panel.close();
      if (caller instanceof HTMLElement && caller.isConnected) caller.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      onClickCapture={(event) => {
        if (event.target instanceof Element) event.target.closest('button')?.focus({ preventScroll: true });
      }}
      onCancel={(event) => {
        event.preventDefault();
        journey.back();
      }}
      className="absolute inset-auto bottom-3 rounded-3xl border border-po-border bg-po-panel/95 p-0 text-sm text-po-hi shadow-2xl backdrop-blur-xl backdrop:bg-transparent"
      style={{
        width: compact ? width - 24 : journey.chatSize,
        left: compact ? 12 : Math.min(56, width * 0.04),
        bottom: compact ? 12 : 'auto',
        top: compact ? 'auto' : '9%',
        maxHeight: compact ? height - 24 : height * 0.81,
        margin: 0,
        ...theme('dark'),
        background: 'linear-gradient(155deg,#442e28ed,#241a24dd)',
        color: '#fff5e4',
        borderColor: '#ffe8b042',
        backdropFilter: 'blur(24px)',
      }}
    >
      <header
        style={{ background: '#332323ed' }}
        className="sticky top-0 z-10 flex items-center justify-between border-b border-po-border-soft px-4 py-2"
      >
        <div>
          <div className="text-xs text-po-dim">
            {title === 'New session' || title === 'Sessions' ? 'Office Mac' : 'Office Mac · Outback'}
          </div>
          <h2 className="text-lg font-semibold">{title}</h2>
        </div>
        <Button variant="ghost" className="min-h-11" onClick={() => journey.back()}>
          Back
        </Button>
      </header>
      <div className="grid grid-cols-1 gap-3 p-4">{children}</div>
    </dialog>
  );
}
function Portrait({ profile }: { profile: string }) {
  return <img className="size-10 shrink-0 rounded-full" alt="" src={crewPortrait(profile, 'face').src} />;
}
const profiles = ['Po', 'Mira', 'Tuck', 'Moth', 'Pip'];
function ArchiveAccess({ roster = false }: { roster?: boolean }) {
  const [checking, check] = useState(true);
  useLayoutEffect(() => {
    if (!checking) return;
    const timer = window.setTimeout(() => check(false), 350);
    return () => window.clearTimeout(timer);
  }, [checking]);
  return (
    <>
      <output>
        Office Mac · Archive ·{' '}
        {checking
          ? 'Checking workspace access…'
          : roster
            ? 'You do not have access to Archive sessions.'
            : 'Read-only. No assistant profiles are available. Choose Outback to start a session.'}
      </output>
      {!checking && (
        <Button type="button" className="min-h-11" variant="outline" onClick={() => check(true)}>
          Retry
        </Button>
      )}
    </>
  );
}
type Attempt = { session: Conversation; outcome: 'accepted' | 'missing' | 'retry' };
function Create({
  journey,
  attempt,
  save,
}: {
  journey: Journey;
  attempt: Attempt | null;
  save: (value: Attempt | null) => void;
}) {
  const [connection, simulate] = useState('online');
  const [assistant, choose] = useState('Po');
  const [workspace, change] = useState('Outback');
  const [name, rename] = useState('');
  const sent = useRef(false);
  const ready = workspace === 'Outback';
  const status = useRef<HTMLOutputElement>(null);
  useLayoutEffect(() => {
    status.current?.focus();
  }, [attempt]);
  // create publishes a confirmed fixture result, not another host request.
  function confirm(session: Conversation) {
    if (sent.current) return;
    sent.current = true;
    save(null);
    if (journey.sessions.some((row) => row.id === session.id)) journey.select(session.id);
    else journey.create(session);
  }
  if (attempt) {
    const { session, outcome } = attempt;
    const retry = outcome === 'retry';
    return (
      <>
        <p>
          Office Mac · Outback · {session.assistant} · {session.title}
        </p>
        <output tabIndex={-1} ref={status}>
          {retry
            ? 'No session was created. You can retry.'
            : 'Connection lost. Check whether the session was created before retrying.'}
        </output>
        <Button
          className="min-h-11"
          onClick={() => {
            if (outcome === 'missing' && !journey.sessions.some((row) => row.id === session.id))
              save({ session, outcome: 'retry' });
            else confirm(session);
          }}
        >
          {retry ? 'Retry' : 'Check session'}
        </Button>
      </>
    );
  }
  return (
    <form
      className="grid grid-cols-1 gap-4"
      onSubmit={(event) => {
        event.preventDefault();
        if (!ready || sent.current) return;
        let n = journey.sessions.length + 1;
        while (journey.sessions.some((row) => row.id === 'new-' + n)) n++;
        const session = {
          id: 'new-' + n,
          assistant,
          profile: assistant.toLowerCase(),
          title: name.trim() || 'New session',
          running: false,
        };
        if (connection === 'accepted' || connection === 'missing') save({ session, outcome: connection });
        else confirm(session);
      }}
    >
      <label>
        Workspace
        <select
          className="mt-1 block min-h-11 w-full rounded-xl border border-po-border bg-po-bg px-3"
          value={workspace}
          onChange={(event) => {
            change(event.target.value);
            choose('Po');
            rename('');
            simulate('online');
          }}
        >
          <option>Outback</option>
          <option>Archive</option>
        </select>
      </label>
      {!ready ? (
        <ArchiveAccess />
      ) : (
        <>
          <fieldset>
            <legend className="mb-2">Assistant</legend>
            <div className="flex flex-wrap gap-1">
              {profiles.map((person) => (
                <Button
                  key={person}
                  type="button"
                  variant={assistant === person ? 'primary' : 'ghost'}
                  aria-pressed={assistant === person}
                  className="h-auto flex-col gap-1 rounded-xl px-2 py-2"
                  onClick={() => choose(person)}
                >
                  <Portrait profile={person.toLowerCase()} />
                  {person}
                </Button>
              ))}
            </div>
          </fieldset>
          <label htmlFor="journey-name">
            Session name (optional)
            <Input
              id="journey-name"
              className="mt-1 min-h-11"
              value={name}
              onChange={(event) => rename(event.target.value)}
            />
          </label>
        </>
      )}
      <Button className="min-h-11" type="submit" disabled={!ready}>
        Create session
      </Button>
      {ready && (
        <details>
          <summary className="cursor-pointer py-3 text-po-dim">Simulate connection loss</summary>
          <select
            aria-label="Creation connection"
            className="min-h-11 w-full rounded-xl border border-po-border bg-po-bg px-2"
            value={connection}
            onChange={(event) => simulate(event.target.value)}
          >
            <option value="online">Stay connected</option>
            <option value="accepted">Disconnect after creation</option>
            <option value="missing">Disconnect before creation</option>
          </select>
        </details>
      )}
    </form>
  );
}
function useOffice() {
  const { items, resolve, access } = useJourneyAttention();
  return { access, office: items.filter((item) => item.host === 'Office Mac'), resolve };
}
function Roster({ journey, monitor, open }: { journey: Journey; monitor: boolean; open: Journey['open'] }) {
  const { office, resolve, access } = useOffice();
  const [question, ask] = useState(false);
  const [answer, reply] = useState('');
  const prompt = office.find((item) => item.kind === 'question');
  const [search, setSearch] = useState('');
  const [filter, setFilter] = useState('All');
  const [scope, setScope] = useState('All workspaces');
  const [pins, setPins] = useState<string[]>([]);
  const inScope = monitor
    ? journey.sessions.filter((row) => row.profile && row.profile !== 'generalist')
    : journey.sessions;
  const rows = inScope.filter((row) => {
    const general = !row.profile || row.profile === 'generalist';
    return (
      (monitor ||
        ((filter === 'All' || (filter === 'Running' ? row.running : !row.running)) &&
          (scope === 'All workspaces' || (scope === 'General') === general))) &&
      [row.title, row.id, row.assistant].join(' ').toLowerCase().includes(search.trim().toLowerCase())
    );
  });
  if (monitor) rows.sort((a, b) => Number(pins.includes(b.id)) - Number(pins.includes(a.id)));
  const has = (id: string) => Number(inScope.some((row) => row.id === id));
  const approvalCount = office.filter((item) => item.kind === 'approval' && has(item.session)).length;
  const questionCount = office.filter((item) => item.kind === 'question' && has(item.session)).length;
  return (
    <>
      {scope !== 'Archive' && access !== 'Available' && <output>Office Mac · Outback · Requests: {access}</output>}
      {monitor ? (
        <p>
          {access === 'Available' && (
            <>
              {approvalCount} {approvalCount === 1 ? 'approval' : 'approvals'} · {questionCount}{' '}
              {questionCount === 1 ? 'question' : 'questions'} ·{' '}
            </>
          )}
          {has('moth')} failed
        </p>
      ) : (
        <>
          <div className="flex flex-wrap gap-1">
            {['All', 'Running', 'Recent'].map((label) => (
              <Button
                key={label}
                className="min-h-11"
                aria-pressed={filter === label}
                variant={filter === label ? 'primary' : 'ghost'}
                onClick={() => setFilter(label)}
              >
                {label}
              </Button>
            ))}
            <select
              className="min-h-11 rounded-xl border border-po-border bg-po-bg px-2"
              aria-label="Workspace filter"
              value={scope}
              onChange={(event) => {
                setScope(event.target.value);
                setSearch('');
                setFilter('All');
              }}
            >
              <option>All workspaces</option>
              <option>Outback</option>
              <option>General</option>
              <option>Archive</option>
            </select>
          </div>
        </>
      )}
      {scope === 'Archive' ? (
        <ArchiveAccess roster />
      ) : (
        <>
          <Input
            type="search"
            className="min-h-11"
            aria-label="Search sessions"
            placeholder="Search sessions"
            value={search}
            onChange={(event) => setSearch(event.target.value)}
          />
          {!rows.length && <output>{journey.sessions.length ? 'No matching sessions.' : 'No sessions yet.'}</output>}
          <div className="divide-y divide-po-border-soft">
            {rows.map((row) => {
              const pinned = pins.includes(row.id);
              const approvals = office.filter((item) => item.kind === 'approval' && item.session === row.id).length;
              const duplicate = journey.sessions.some(
                (other) => other.id !== row.id && other.title === row.title && other.assistant === row.assistant,
              );
              return (
                <div key={row.id} className="flex flex-wrap items-center gap-1 py-2">
                  <button
                    className="flex min-h-11 min-w-0 flex-1 items-center gap-2 rounded-xl p-1 text-left hover:bg-po-bg active:opacity-75"
                    aria-current={row.id === journey.selected?.id}
                    onClick={() => journey.select(row.id)}
                  >
                    <Portrait profile={row.profile} />
                    <span className="min-w-0 break-words">
                      <strong>{row.assistant}</strong> · {row.title}
                      {duplicate ? ' · ' + row.id : ''}
                      <small className={row.id === 'moth' ? 'block text-po-red' : 'block text-po-dim'}>
                        {row.id === 'moth' ? 'Export failed' : row.running ? 'Running' : 'Recent'}
                      </small>
                    </span>
                  </button>
                  {monitor && (
                    <Button
                      className="min-h-11"
                      variant="ghost"
                      aria-pressed={pinned}
                      onClick={() => setPins(pinned ? pins.filter((id) => id !== row.id) : [...pins, row.id])}
                    >
                      {pinned ? 'Unpin' : 'Pin'}
                    </Button>
                  )}
                  {prompt?.session === row.id && !answer && (
                    <Button className="min-h-11" variant="ghost" onClick={() => ask(true)}>
                      Question
                    </Button>
                  )}
                  {approvals > 0 && (
                    <Button
                      className="min-h-11"
                      variant="ghost"
                      aria-label={'Queue for ' + row.title}
                      onClick={() => open('queue', row.id)}
                    >
                      {approvals} {approvals === 1 ? 'approval' : 'approvals'}
                    </Button>
                  )}
                </div>
              );
            })}
          </div>
          {answer && <output>Build lighting: {answer}</output>}
          {question && prompt && (
            <Sheet title="Build question" journey={{ ...journey, back: () => ask(false) }}>
              <p>{prompt.summary}</p>
              {['Day', 'Night'].map((choice) => (
                <Button
                  key={choice}
                  className="min-h-11"
                  onClick={() => {
                    resolve(prompt, 'Build lighting: ' + choice);
                    reply(choice);
                    ask(false);
                  }}
                >
                  {choice}
                </Button>
              ))}
            </Sheet>
          )}
        </>
      )}
      {!monitor && scope !== 'Archive' && (
        <Button className="min-h-11" onClick={() => open('create')}>
          New session
        </Button>
      )}
    </>
  );
}
function Queue({ journey }: { journey: Journey }) {
  const { office, resolve, access } = useOffice();
  const [review, inspect] = useState<RequestItem>();
  const row = journey.sessions.find((session) => session.id === journey.subject?.id);
  const approvals = office.filter((item) => item.session === row?.id && item.kind === 'approval');
  if (!row) return <output>Session unavailable.</output>;
  return (
    <>
      <div className="flex items-center gap-2">
        <Portrait profile={row.profile} />
        <strong>
          {row.assistant} · {row.title}
        </strong>
      </div>
      {approvals.map((approval) => (
        <section key={pointer(approval)}>
          <h3>{approval.summary}</h3>
          {pointer(approval) === evidence.pointer && approval.revision === evidence.revision && (
            <p>
              Revision {approval.revision} · <code>{evidence.path}</code> · {evidence.impact}
            </p>
          )}
          <Button variant="outline" className="min-h-11" onClick={() => inspect(approval)}>
            Review
          </Button>
        </section>
      ))}
      {!approvals.length && <output>{access === 'Available' ? 'No pending approvals.' : 'Requests: ' + access}</output>}
      {review && (
        <JourneyReview
          item={review}
          items={office}
          resolve={(message) => {
            resolve(review, message);
            inspect(undefined);
          }}
          close={() => inspect(undefined)}
          preferences={journey.preferences}
        />
      )}
      <Button className="min-h-11" onClick={() => journey.select(row.id)}>
        Open session
      </Button>
    </>
  );
}
export function JourneyWorkspace(props: Journey) {
  const [attempt, save] = useState<Attempt | null>(null);
  if (!props.panel || !['sessions', 'monitor', 'queue', 'create'].includes(props.panel)) return null;
  return (
    <WorkspaceStack {...props}>
      <Create journey={props} attempt={attempt} save={save} />
    </WorkspaceStack>
  );
}
function WorkspaceStack(props: Journey & { children: ReactNode }) {
  const { panel } = props;
  const [caller, remember] = useState<'sessions' | 'monitor' | null>(null);
  const nested = panel === 'queue' || panel === 'create';

  const list = nested ? (props.ancestors?.at(-1) ?? caller) : panel;
  return (
    <>
      {(list === 'sessions' || list === 'monitor') && (
        <Sheet key={list} journey={props} title={list === 'sessions' ? 'Sessions' : 'Workspace monitor'}>
          <Roster
            journey={props}
            monitor={list === 'monitor'}
            open={(next, id) => {
              remember(list);
              props.open(next, id);
            }}
          />
        </Sheet>
      )}
      {panel === 'create' && (
        <Sheet journey={props} title="New session">
          {props.children}
        </Sheet>
      )}
      {panel === 'queue' && (
        <Sheet journey={props} title="Session queue">
          <Queue journey={props} />
        </Sheet>
      )}
    </>
  );
}
