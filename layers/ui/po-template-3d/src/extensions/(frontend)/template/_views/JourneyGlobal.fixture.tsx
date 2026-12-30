import { Button } from '@agimon-ai/po-web-components';
import { createContext, useContext, type CSSProperties } from 'react';
import { useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import previewImage from '../_assets/bushnight.webp?url';
import portrait from '../_assets/po.webp?url';
import type { Journey, Preferences } from './Journey.fixture';
import {
  checks,
  decisionAllowed,
  evidence,
  findRequest,
  pointer,
  requests,
  saveLayout,
  type Check,
  type Defaults,
  type Host,
  type Layout,
  type RequestItem,
  type Target,
} from './JourneyGlobalState.fixture';

const titles = { home: 'Home', settings: 'Settings', metrics: 'Metrics', calendar: 'Calendar', requests: 'Requests' };
const hosts: Host[] = ['Office Mac', 'Travel Mac'];
const accessStates = [
  'Available',
  'Connecting',
  'Identity unresolved',
  'Loading',
  'Empty',
  'Denied',
  'Revoked',
  'Unreachable',
  'Missing',
  'Partial',
  'Offline',
] as const;
type Access = (typeof accessStates)[number];

export const JourneyTheme = createContext<(mode: 'dark' | 'light') => CSSProperties>(() => ({}));
function Sheet({
  title,
  back,
  children,
  preferences,
}: {
  title: string;
  back: () => void;
  children: ReactNode;
  preferences: Preferences;
}) {
  const theme = useContext(JourneyTheme);
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    const caller = document.activeElement;
    const parent = caller?.closest('dialog');
    dialog.showModal();
    return () => {
      dialog.close();
      if (!parent?.open) return;
      const target = caller instanceof HTMLElement && caller.isConnected ? caller : parent.querySelector('button');
      target?.focus({ preventScroll: true });
    };
  }, []);
  return (
    <dialog
      ref={ref}
      aria-label={title}
      data-theme={preferences.dark ? 'dark' : 'light'}
      onCancel={(event) => {
        event.preventDefault();
        event.stopPropagation();
        back();
      }}
      className="absolute inset-0 m-auto max-w-lg rounded-2xl border border-po-border bg-po-panel p-0 text-base text-po-text shadow-xl backdrop:bg-po-deep/30 [&_button]:min-h-11 [&_select]:min-h-11 [&_select]:rounded-md [&_select]:border [&_select]:border-po-border [&_select]:bg-po-panel [&_select]:px-2"
      style={{
        ...theme(preferences.dark ? 'dark' : 'light'),
        width: 'min(32rem, 94vw)',
        maxHeight: 'calc(94dvh - env(safe-area-inset-top) - env(safe-area-inset-bottom))',
        backgroundColor:
          'color-mix(in srgb, var(--po-panel) ' + Math.max(75, preferences.opacity * 100) + '%, transparent)',
        backdropFilter: 'blur(22px)',
      }}
    >
      <header className="sticky top-0 z-10 flex items-center gap-4 border-b border-po-border-soft bg-po-panel px-4 py-2">
        <Button variant="ghost" onClick={back}>
          Back
        </Button>
        <h1 className="text-lg font-semibold text-po-hi">{title}</h1>
      </header>
      <div className="space-y-4 p-5">{children}</div>
    </dialog>
  );
}

function Scenario<T extends string>({
  label,
  options,
  value,
  change,
}: {
  label: string;
  options: readonly T[];
  value: T;
  change: (next: T) => void;
}) {
  return (
    <label className="flex flex-wrap items-center justify-between gap-2">
      {label}
      <select value={value} onChange={(event) => change(options[event.currentTarget.selectedIndex]!)}>
        {options.map((option) => (
          <option key={option}>{option}</option>
        ))}
      </select>
    </label>
  );
}

function Appearance({ defaults, save }: { defaults: Defaults; save: (next: Defaults) => void }) {
  const [target, setTarget] = useState<Target>('Outback');
  const [choice, choose] = useState(defaults[target]);
  const [pending, switchTo] = useState<Target>();
  const [undo, setUndo] = useState<Defaults>();
  const [status, setStatus] = useState('Ready');
  const [notice, notify] = useState('');
  function change(next: Target, values: Defaults) {
    setTarget(next);
    choose(values[next]);
    switchTo(undefined);
  }
  const dirty = choice !== defaults[target];
  const blocked = status !== 'Ready' && (choice === 'Outback' || status === 'Conflict' || status === 'Offline');
  function commit() {
    if (blocked || !dirty) return;
    const result = saveLayout(defaults, target, choice);
    setUndo(defaults);
    save(result.defaults);
    notify(result.notice);
    if (pending) change(pending, result.defaults);
  }
  return (
    <div className="space-y-3">
      <Scenario
        label="Default for"
        options={['Office Mac', 'Outback'] as const}
        value={target}
        change={(next) => (dirty ? switchTo(next) : change(next, defaults))}
      />
      <Scenario<Layout>
        label="Layout"
        options={target === 'Office Mac' ? ['Outback', 'Elegant'] : ['Inherit', 'Outback', 'Elegant']}
        value={choice}
        change={choose}
      />
      <p>
        Saved: {defaults[target]}
        {defaults[target] === 'Inherit' ? ' from Office Mac (' + defaults['Office Mac'] + ')' : ''}
      </p>
      <Scenario
        label="Compatibility"
        options={['Ready', 'Checking', 'Unavailable', 'Cancelled', 'Timeout', 'Conflict', 'Offline']}
        value={status}
        change={setStatus}
      />
      {status !== 'Ready' && (
        <div aria-live="polite">
          {status === 'Checking'
            ? 'Checking graphics…'
            : status === 'Conflict'
              ? 'Settings changed. Refresh before saving.'
              : status === 'Offline'
                ? 'Offline. Reconnect before saving.'
                : 'Outback unavailable. Fallback keeps your saved layout.'}{' '}
          <Button onClick={() => setStatus(status === 'Checking' ? 'Cancelled' : 'Ready')}>
            {status === 'Checking' ? 'Cancel check' : 'Retry'}
          </Button>
        </div>
      )}
      <div className="flex flex-wrap gap-2">
        {pending ? (
          <>
            <p>
              Save changes to {target} before switching to {pending}?
            </p>
            <Button disabled={blocked || !dirty} onClick={commit}>
              Save &amp; switch
            </Button>
            <Button onClick={() => change(pending, defaults)}>Discard &amp; switch</Button>
            <Button onClick={() => switchTo(undefined)}>Cancel</Button>
          </>
        ) : (
          <>
            <Button disabled={!dirty || blocked} onClick={commit}>
              {choice === 'Inherit' ? 'Use host default' : 'Set as default'}
            </Button>
            {undo && (
              <Button
                disabled={status !== 'Ready'}
                onClick={() => {
                  save(undo);
                  choose(undo[target]);
                  setUndo(undefined);
                  notify('Previous defaults restored.');
                }}
              >
                Undo
              </Button>
            )}
          </>
        )}
      </div>
      <p aria-live="polite">{notice}</p>
    </div>
  );
}

export function JourneyReview({
  item,
  items,
  resolve,
  close,
  preferences,
}: {
  item: RequestItem;
  items: RequestItem[];
  resolve: (message: string) => void;
  close: () => void;
  preferences: Preferences;
}) {
  const [check, setCheck] = useState<Check>('Current');
  const [inspection, inspect] = useState<'closed' | 'loading' | 'loaded'>('closed');
  const [text, write] = useState('');
  const [rejecting, reject] = useState(false);
  const approval = item.kind === 'approval';
  const pinned = pointer(item) === evidence.pointer;
  const allowed = () => decisionAllowed(items, item, check, inspection === 'loaded');
  function finish(message: string) {
    if (allowed()) resolve(message);
  }
  return (
    <Sheet title={approval ? 'Review request' : 'Answer ' + item.name} back={close} preferences={preferences}>
      {check !== 'Revoked access' && (
        <>
          <p>
            {item.host} / Outback / {item.name} · Revision {item.revision}
          </p>
          <h2 className="font-semibold text-po-hi">{item.summary}</h2>
          {pinned && (
            <>
              <p>
                <code>{evidence.path}</code> · {evidence.impact}
              </p>
              {check === 'Current' &&
                item.revision === evidence.revision &&
                item.preview === evidence.preview &&
                (inspection !== 'closed' ? (
                  <figure>
                    <img
                      className="w-full rounded-lg"
                      src={previewImage}
                      data-preview={item.preview}
                      onLoad={() => inspect('loaded')}
                      onError={() => setCheck('Missing evidence')}
                      alt="Camp at dusk"
                    />
                    <figcaption>Proposed preview · Revision {evidence.revision}</figcaption>
                  </figure>
                ) : (
                  <Button onClick={() => inspect('loading')}>Inspect preview</Button>
                ))}
            </>
          )}
          {(!approval || rejecting) && (
            <label className="block">
              {approval ? 'Rejection feedback' : 'Answer'}
              <textarea
                className="block w-full rounded-md border border-po-border bg-po-bg p-3"
                value={text}
                onChange={(event) => write(event.target.value)}
              />
            </label>
          )}
          <div className="flex flex-wrap gap-2">
            {approval && !rejecting ? (
              <>
                <Button variant="primary" disabled={!allowed()} onClick={() => finish('Approved')}>
                  Allow
                </Button>
                <Button disabled={!allowed()} onClick={() => reject(true)}>
                  Reject
                </Button>
              </>
            ) : (
              <Button
                disabled={!allowed() || !text.trim()}
                onClick={() => finish((approval ? 'Rejected: ' : 'Answered: ') + text.trim())}
              >
                {approval ? 'Confirm rejection' : 'Send answer'}
              </Button>
            )}
            <Button onClick={close}>Close</Button>
          </div>
        </>
      )}
      {check !== 'Current' && (
        <p aria-live="polite">
          {check}. {approval ? 'Decision' : 'Answer'} unavailable.
        </p>
      )}
      {check !== 'Current' && check !== 'Revoked access' && (
        <Button
          onClick={() => {
            inspect('closed');
            setCheck('Current');
          }}
        >
          {check === 'Offline' ? 'Reconnect' : 'Refresh request'}
        </Button>
      )}
      <Scenario
        label="Review state"
        value={check}
        options={pinned ? checks : checks.filter((option) => !option.includes('evidence'))}
        change={(next) => {
          if (next === 'Resolved elsewhere') {
            resolve(next);
            return;
          }
          if (next === 'Revoked access') {
            write('');
            reject(false);
          }
          inspect('closed');
          setCheck(next);
        }}
      />
    </Sheet>
  );
}

function Personal({
  preferences,
  preview,
  close,
}: {
  preferences: Preferences;
  preview: Journey['preview'];
  close: () => void;
}) {
  const [restore] = useState(() => () => preview(preferences));
  const applied = useRef(false);
  useLayoutEffect(
    () => () => {
      if (!applied.current) restore();
    },
    [restore],
  );
  const cancel = close;
  return (
    <Sheet title="Preferences" preferences={preferences} back={cancel}>
      <p>For this profile in this window only. No layout changes.</p>
      <fieldset>
        {(
          [
            ['day', 'Daylight'],
            ['dark', 'Dark theme'],
            ['reduced', 'Reduced motion'],
            ['paused', 'Pause animation'],
          ] as const
        ).map(([key, label]) => (
          <label className="flex min-h-11 items-center gap-3" key={key}>
            <input
              type="checkbox"
              checked={preferences[key]}
              onChange={() => preview({ ...preferences, [key]: !preferences[key] })}
            />
            {label}
          </label>
        ))}
      </fieldset>
      <label className="block">
        Panel opacity · {Math.round(preferences.opacity * 100)}%
        <input
          className="block min-h-11 w-full"
          type="range"
          min={75}
          max={100}
          value={Math.round(preferences.opacity * 100)}
          onChange={(event) => preview({ ...preferences, opacity: Number(event.target.value) / 100 })}
        />
      </label>
      <div className="flex gap-2">
        <Button
          variant="primary"
          onClick={() => {
            applied.current = true;
            close();
          }}
        >
          Apply
        </Button>
        <Button onClick={cancel}>Cancel</Button>
      </div>
    </Sheet>
  );
}

function useAttentionState() {
  const [pending, setPending] = useState(requests);
  const [access, setAccess] = useState<Access>('Available');
  const [notice, notify] = useState('');
  const [remote, setRemote] = useState('No changes');
  const resolved = remote === 'Build resolved elsewhere';
  // Simulate the host changing independently. Do not offer a stale decision before refresh.
  const snapshot = resolved ? pending.filter((row) => pointer(row) !== evidence.pointer) : pending;
  function resolve(item: RequestItem, message: string) {
    if (access !== 'Available' || findRequest(snapshot, pointer(item))?.revision !== item.revision) return;
    setPending((rows) => rows.filter((row) => pointer(row) !== pointer(item) || row.revision !== item.revision));
    notify(item.name + ': ' + message);
  }
  function refresh(reason: string) {
    setPending(snapshot);
    setAccess('Available');
    setRemote('No changes');
    notify(reason + ': requests refreshed. ' + (resolved ? 'Build resolved elsewhere. ' : '') + 'No actions replayed.');
  }
  return {
    remote,
    setRemote,
    refresh,
    items: access === 'Available' ? snapshot : [],
    access,
    setAccess,
    notice,
    notify,
    resolve,
  };
}
const Attention = createContext<ReturnType<typeof useAttentionState> | null>(null);
export function JourneyAttentionProvider({ children }: { children: ReactNode }) {
  return <Attention.Provider value={useAttentionState()}>{children}</Attention.Provider>;
}
export function useJourneyAttention() {
  const local = useAttentionState();
  return useContext(Attention) ?? local;
}

type Page = keyof typeof titles;
export function JourneyGlobal(props: Journey) {
  const { panel, preferences, sessions } = props;
  const { remote, setRemote, refresh, items, access, setAccess, resolve, notice, notify } = useJourneyAttention();
  const [host, setHost] = useState<Host>('Office Mac');
  const [defaults, save] = useState<Defaults>({ 'Office Mac': 'Outback', Outback: 'Inherit' });
  const [review, setReview] = useState<RequestItem>();
  const [detail, show] = useState<'Preferences' | 'Camp review'>();
  if (review && panel !== 'requests') setReview(undefined);
  if (detail && panel !== (detail === 'Preferences' ? 'settings' : 'calendar')) show(undefined);
  const pages = [...(props.ancestors ?? []), panel].filter(
    (item): item is Page => !!item && Object.hasOwn(titles, item),
  );
  if (!pages.length) return null;
  function leave() {
    notify('');
    props.back();
  }
  const available = access === 'Available';
  function inspect(key: string) {
    const item = findRequest(scope, key);
    if (item) setReview(item);
    else notify('Request unavailable. Showing current requests.');
  }
  const scope = items.filter((item) => item.host === host);
  return (
    <>
      {pages.map((page) => (
        <Sheet key={page} title={titles[page]} preferences={preferences} back={leave}>
          {available && page === 'home' && (
            <>
              <div className="flex items-center gap-4">
                <img className="size-16 rounded-full bg-po-bg object-contain" src={portrait} alt="" />
                <div>
                  <h2 className="font-semibold text-po-hi">Po</h2>
                  <p>Personal space</p>
                </div>
              </div>
              <div className="flex flex-wrap gap-2">
                <Button onClick={() => props.open('sessions')}>Sessions</Button>
                <Button onClick={() => props.open('calendar')}>Calendar</Button>
                <Button onClick={() => props.open('settings')}>Settings</Button>
              </div>
              <details>
                <summary className="min-h-11 cursor-pointer">Profiles</summary>
                {Array.from(new Set(sessions.map((session) => session.assistant))).join(', ')}
              </details>
              <details>
                <summary className="min-h-11 cursor-pointer">Plugins</summary>Outback · Web layout
              </details>
              <details>
                <summary className="min-h-11 cursor-pointer">Space</summary>Office Mac / Outback
              </details>
            </>
          )}
          {available && page === 'calendar' && <p>All hosts · Today</p>}
          {available && page === 'settings' && <p>Office Mac / Outback</p>}
          {available && page === 'metrics' && <p>Office Mac · Today</p>}
          {available && page === 'requests' && <p>{host} / Outback</p>}
          {available && notice && page === panel && <p aria-live="polite">{notice}</p>}
          {available ? (
            <>
              {page === 'home' && (
                <section className="space-y-2">
                  <h2 className="font-semibold text-po-hi">Today</h2>
                  {hosts.map((owner) => {
                    const rows = items.filter((item) => item.host === owner);
                    const approvals = rows.filter((item) => item.kind === 'approval').length;
                    const questions = rows.length - approvals;
                    return (
                      <Button
                        size="card"
                        key={owner}
                        onClick={() => {
                          setHost(owner);
                          notify('');
                          props.open('requests');
                        }}
                      >
                        <strong>{owner}</strong>
                        <span>
                          {approvals} {approvals === 1 ? 'approval' : 'approvals'} · {questions}{' '}
                          {questions === 1 ? 'question' : 'questions'}
                        </span>
                      </Button>
                    );
                  })}
                  {sessions
                    .filter((row) => row.id === 'tuck')
                    .map((row) => (
                      <Button key={row.id} size="card" onClick={() => props.select(row.id)}>
                        {row.assistant} · {row.title} · {row.running ? 'Running' : 'Paused'}
                      </Button>
                    ))}
                  <Button size="card" onClick={() => props.open('settings')}>
                    Office Mac · Settings
                  </Button>
                </section>
              )}
              {page === 'calendar' && (
                <Button size="card" onClick={() => show('Camp review')}>
                  14:00 · Camp review
                </Button>
              )}
              {page === 'settings' && (
                <>
                  <div className="flex flex-wrap gap-2">
                    <Button onClick={() => show('Preferences')}>Preferences</Button>
                    <Button onClick={() => props.open('metrics')}>Metrics</Button>
                  </div>
                  <h2 className="font-semibold text-po-hi">Appearance</h2>
                  <Appearance defaults={defaults} save={save} />
                </>
              )}
              {page === 'metrics' && (
                <dl className="grid grid-cols-2 gap-3">
                  <dt>Sessions</dt>
                  <dd>{sessions.length}</dd>
                  <dt>Running</dt>
                  <dd>{sessions.filter((item) => item.running).length}</dd>
                  <dt>Pending requests</dt>
                  <dd>{items.filter((item) => item.host === 'Office Mac').length}</dd>
                </dl>
              )}
              {page === 'requests' && (
                <>
                  {(['approval', 'question'] as const).map((kind) => (
                    <section key={kind} className="space-y-2">
                      <h2 className="font-semibold text-po-hi">{kind === 'question' ? 'Questions' : 'Approvals'}</h2>
                      {scope
                        .filter((item) => item.kind === kind)
                        .map((item) => (
                          <Button key={pointer(item)} size="card" onClick={() => inspect(pointer(item))}>
                            {item.name} · {item.summary}
                          </Button>
                        ))}
                      {!scope.some((item) => item.kind === kind) && <p>None pending</p>}
                    </section>
                  ))}
                  <Button variant="link" onClick={() => inspect('missing')}>
                    Check missing request
                  </Button>
                </>
              )}
            </>
          ) : (
            <div aria-live="polite">
              {access}
              {access === 'Identity unresolved'
                ? '. Preferences stay in memory in this window.'
                : access === 'Partial' || access === 'Offline'
                  ? '. Data may be stale.'
                  : access === 'Empty'
                    ? '. Nothing to show.'
                    : '.'}{' '}
              <Button onClick={() => refresh(access === 'Offline' ? 'Reconnected' : 'Retry')}>
                {access === 'Offline' ? 'Reconnect' : 'Retry'}
              </Button>
            </div>
          )}
          <details className="border-t border-po-border-soft pt-3">
            <summary className="min-h-11 cursor-pointer text-po-dim">Preview conditions</summary>
            <Scenario
              label="Access"
              value={access}
              options={accessStates}
              change={(next) => (next === 'Available' ? refresh('Connected') : setAccess(next))}
            />
            {(available || access === 'Offline' || access === 'Partial') && (
              <Scenario
                label="Host update"
                value={remote}
                options={['No changes', 'Build resolved elsewhere']}
                change={setRemote}
              />
            )}
            {available && (
              <div className="flex flex-wrap gap-2">
                {['Reload', 'Restart', 'Switch window', 'Switch device'].map((reason) => (
                  <Button key={reason} onClick={() => refresh(reason)}>
                    {reason}
                  </Button>
                ))}
              </div>
            )}
          </details>
        </Sheet>
      ))}
      {available && panel === 'settings' && detail === 'Preferences' && (
        <Personal preferences={preferences} preview={(value) => props.preview(value)} close={() => show(undefined)} />
      )}
      {available && panel === 'calendar' && detail === 'Camp review' && (
        <Sheet title={detail} preferences={preferences} back={() => show(undefined)}>
          Today · 14:00 to 14:30 · Office Mac / Outback / Design review
        </Sheet>
      )}
      {available && panel === 'requests' && review && (
        <JourneyReview
          preferences={preferences}
          item={review}
          items={scope}
          close={() => setReview(undefined)}
          resolve={(message) => {
            resolve(review, message);
            setReview(undefined);
          }}
        />
      )}
    </>
  );
}
