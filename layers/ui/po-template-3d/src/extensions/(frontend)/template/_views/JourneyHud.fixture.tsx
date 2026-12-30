import {
  ArrowUpRightIcon,
  Button,
  CloseIcon,
  MicIcon,
  PaperclipIcon,
  PlayIcon,
  PlusIcon,
  SendIcon,
  ShrinkIcon,
  StopIcon,
  UsersIcon,
} from '@agimon-ai/po-web-components';
import { useEffectEvent, useLayoutEffect, useRef, useState, type ReactNode } from 'react';

import type { Journey } from './Journey.fixture';
import { hudStyles } from './JourneyHudStyles.fixture';

const recent = [
  ['Mira', 'The design review is ready.'],
  ['You', 'How is the build going?'],
  ['Po', 'Tuck is checking the last change.'],
  ['Tuck', 'The preview is ready to test.'],
];
const tabs = {
  Git: 'git',
  Document: 'document',
  Image: 'image',
  Tasks: 'tasks',
  Calendar: 'sessionCalendar',
  Author: 'author',
} as const;
const previews = {
  Git: 'Outback / main · Clean',
  Calendar: 'Today · 14:00 to 14:30 · Session review',
  Document: 'Release notes · The camp now keeps conversations in view.',
  Image: 'Camp colour study',
  Tasks: 'Review the preview · In progress',
  Author: 'Draft · Welcome to Outback',
};
type Action = 'Actions' | 'Attach' | 'Voice' | 'Audience' | 'Run';
const petals = [
  ['Attach', PaperclipIcon],
  ['Voice', MicIcon],
  ['Audience', UsersIcon],
  ['Run', PlayIcon],
] as const;

function Modal({ label, back, children }: { label: string; back: () => void; children: ReactNode }) {
  const ref = useRef<HTMLDialogElement>(null);
  useLayoutEffect(() => {
    const dialog = ref.current!;
    dialog.showModal();
    dialog.querySelector<HTMLElement>('[data-initial]')?.focus();
    return () => dialog.close();
  }, [label]);
  return (
    <dialog
      className="journey-modal"
      ref={ref}
      aria-label={label}
      onCancel={(event) => {
        event.preventDefault();
        back();
      }}
    >
      {children}
    </dialog>
  );
}

function Panels(props: Journey) {
  const { selected, subject, sessions } = props;
  const panel = props.panel === 'queue' && props.ancestors?.at(-1) === 'activity' ? 'activity' : props.panel;
  const session = subject ?? selected;
  const sessionId = session?.id;
  const recover = useEffectEvent((id: string) => props.select(id));
  const fromTools = props.ancestors?.at(-1) === 'tools';
  const origin = useRef({ group: '', scroll: 0 });
  const groups = useRef<HTMLFieldSetElement>(null);
  const preview = (Object.keys(tabs) as (keyof typeof tabs)[]).find((key) => tabs[key] === panel);
  const [missing, setMissing] = useState<'group' | 'tab' | null>(null);
  const child = session?.id === 'mira' && sessions.find((item) => item.id === 'tuck');
  useLayoutEffect(() => {
    if (panel !== 'tools') {
      if (preview && fromTools) origin.current.group = preview;
      else if (!preview && origin.current.group !== 'child') origin.current.group = '';
      return;
    }
    const list = groups.current;
    if (list) {
      const button = list.querySelector<HTMLElement>('[data-group="' + origin.current.group + '"]');
      (button ?? list).focus({ preventScroll: true });
      list.scrollTop = button ? origin.current.scroll : 0;
      if (missing === 'group' && origin.current.group === 'Git' && sessionId) recover(sessionId);
      origin.current.group = '';
    }
  }, [panel, preview, sessionId, missing, fromTools]);
  if (!session || (panel !== 'activity' && panel !== 'tools' && !preview)) return null;
  const label = panel === 'activity' ? 'Activity' : panel === 'git' ? 'Worktrees' : (preview ?? 'Tools');
  const leave = () => (preview === 'Git' && missing === 'group' ? props.select(session.id) : props.back());
  return (
    <Modal label={label} back={leave}>
      <Button onClick={leave}>Back</Button>
      <h2>{label}</h2>
      <p>
        {session.assistant} · {session.title}
      </p>
      {panel === 'activity' ? (
        <>
          <p>{session.running ? 'Working' : 'Up to date'}</p>
          <Button onClick={() => props.open('tools', session.id)}>Tools</Button>
          <Button onClick={() => props.open('queue', session.id)}>Queue</Button>
        </>
      ) : preview ? (
        <>
          {preview === 'Git' && missing === 'tab' ? (
            <p role="alert">Worktrees unavailable. Go back to choose another tool.</p>
          ) : (
            <p>{previews[preview]}</p>
          )}
          {preview === 'Git' &&
            (missing === 'group' ? (
              <output>Git removed. Back returns to this conversation.</output>
            ) : (
              <details>
                <summary>Tool availability</summary>
                <Button onClick={() => setMissing('group')}>Remove Git group</Button>
                <Button onClick={() => setMissing('tab')}>Disable Worktrees</Button>
              </details>
            ))}
          {preview === 'Image' && (
            <div
              aria-hidden="true"

              style={{ height: 100, background: 'linear-gradient(#43294f,#ffbd79)' }}
            />
          )}
        </>
      ) : (
        <fieldset className="journey-groups" aria-label="Activity groups" tabIndex={-1} ref={groups} data-initial>
          {(Object.keys(tabs) as (keyof typeof tabs)[]).map((group) =>
            group === 'Git' && missing === 'group' ? null : (
              <Button
                key={group}
                data-group={group}
                onClick={() => {
                  origin.current = { group, scroll: groups.current!.scrollTop };
                  props.open(tabs[group], session.id);
                }}
              >
                {group}
              </Button>
            ),
          )}
          {child && (
            <Button
              data-group="child"
              onClick={() => {
                origin.current = { group: 'child', scroll: groups.current!.scrollTop };
                props.select(child.id);
              }}
            >
              Child conversation · {child.assistant} · {child.title}
            </Button>
          )}
          {missing && <Button onClick={() => setMissing(null)}>Restore Git tools</Button>}
        </fieldset>
      )}
    </Modal>
  );
}

export function JourneyHud(props: Journey) {
  const { selected, recipient, draft, opening, panel, compact, dockHeight, chatSize } = props;
  const [expanded, expand] = useState(false);
  const [focused, focus] = useState(false);
  const [action, setAction] = useState<Action | null>(props.initialActions ? 'Actions' : null);
  const [attachments, attach] = useState<Record<string, string>>({});
  const [messages, update] = useState<Record<string, string[]>>({});
  const [failed, fail] = useState(false);
  const region = useRef<HTMLElement>(null);
  const log = useRef<HTMLDivElement>(null);
  const positions = useRef({ expanded: 0, compact: 0 });
  const wheel = useRef<HTMLDialogElement>(null);
  const trigger = useRef<HTMLButtonElement>(null);
  const field = useRef<HTMLInputElement>(null);
  const id = selected?.id ?? '';
  const file = attachments[id];
  const parent = id === 'tuck' && props.sessions.find((item) => item.id === 'mira');
  const play = Boolean(focused || draft || file || action);
  const history =
    id === 'mira'
      ? recent
      : [
          ['You', 'What are we reviewing?'],
          [selected?.assistant ?? '', selected?.title ?? ''],
          ['You', 'Any updates?'],
          [selected?.assistant ?? '', selected?.running ? 'Working on it.' : 'Ready for your next message.'],
        ];
  const lines = opening ? [] : [...history, ...(messages[id] ?? []).map((text) => ['You', text])];
  const [previous, setPrevious] = useState(id);
  if (previous !== id) {
    setPrevious(id);
    expand(false);
    focus(false);
    fail(false);
    setAction(null);
  }
  if (panel && action) setAction(null);
  useLayoutEffect(() => {
    positions.current = { expanded: 0, compact: 0 };
    if (!opening) region.current?.focus();
  }, [id, opening]);
  useLayoutEffect(() => {
    if (log.current) log.current.scrollTop = expanded ? positions.current.expanded : positions.current.compact;
  }, [expanded, id]);

  useLayoutEffect(() => {
    if (panel || action || !id) return;
    function keydown(e: KeyboardEvent) {
      if (
        e.target === region.current &&
        e.key.length === 1 &&
        !e.metaKey &&
        !e.ctrlKey &&
        !e.altKey &&
        !e.isComposing &&
        !opening
      ) {
        e.preventDefault();
        props.setDraft(draft + e.key);
        field.current?.focus();
      }

      if (e.key !== 'Escape' || e.isComposing || e.defaultPrevented) return;
      e.stopPropagation();
      e.preventDefault();
      if (expanded) expand(false);
      else props.back();
    }
    window.addEventListener('keydown', keydown, true);
    return () => window.removeEventListener('keydown', keydown, true);
  }, [expanded, panel, action, id, props, draft, opening]);
  // Keep the dock reachable in one tap, unlike nested modal controls.
  useLayoutEffect(() => {
    if (action !== 'Actions') return;
    wheel.current?.querySelector<HTMLElement>('button')?.focus({ preventScroll: true });
    function outside(event: Event) {
      const target = event.target as Node;
      if (!wheel.current?.contains(target) && !trigger.current?.contains(target)) setAction(null);
    }
    function escape(event: KeyboardEvent) {
      if (event.key !== 'Escape' || event.isComposing) return;
      event.preventDefault();
      event.stopPropagation();
      setAction(null);
      trigger.current?.focus();
    }
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('focusin', outside, true);
    window.addEventListener('keydown', escape, true);
    return () => {
      document.removeEventListener('pointerdown', outside, true);
      document.removeEventListener('focusin', outside, true);
      window.removeEventListener('keydown', escape, true);
    };
  }, [action]);
  function send() {
    if (!selected || opening || (!draft.trim() && !file)) return;
    if (draft.trim() === '/fail') {
      fail(true);
      return;
    }
    const text = [draft.trim(), file].filter(Boolean).join(' · ');
    update({ ...messages, [id]: [...(messages[id] ?? []), selected.running ? 'Queued: ' + text : text] });
    attach({ ...attachments, [id]: '' });
    props.setDraft('');
    props.setRunning(true);
    setAction(null);
    fail(false);
    field.current?.focus();
  }
  const focusAfterClose = useRef(false);
  useLayoutEffect(() => {
    if (!action && focusAfterClose.current) {
      focusAfterClose.current = false;
      trigger.current?.focus();
    }
  }, [action]);
  const dismiss = () => {
    if (action === 'Actions') trigger.current?.focus();
    setAction(action === 'Actions' ? null : 'Actions');
  };
  const enabled = !opening && Boolean(draft.trim() || file);
  return (
    <>
      <style>{hudStyles}</style>
      {selected && (
        <section
          className="journey-hud"
          data-expanded={expanded}
          ref={region}
          aria-label={'Conversation with ' + recipient}
          aria-busy={opening}
          tabIndex={-1}
          data-mode={play ? 'Play' : 'Stream'}
          style={{
            bottom: dockHeight + 6,
            right: compact || expanded ? 8 : undefined,
            left: 8,
            width: compact || expanded ? undefined : chatSize - 16,
            top: expanded ? 8 : undefined,
            maxHeight: expanded ? undefined : compact ? chatSize - 12 : 'calc(100% - ' + (dockHeight + 20) + 'px)',
          }}
        >
          <header>
            <strong aria-live="polite">{recipient}</strong>
            <Button onClick={() => props.open('activity', id)}>Activity</Button>
            <Button onClick={() => props.open('tools', id)}>Tools</Button>
            <Button
              onMouseDown={(event) => event.preventDefault()}
              aria-label={expanded ? 'Collapse' : 'Expand'}
              onClick={() => expand(!expanded)}
            >
              {expanded ? <ShrinkIcon /> : <ArrowUpRightIcon />}
            </Button>
            <Button aria-label="Close conversation" onClick={() => props.back()}>
              <CloseIcon />
            </Button>
          </header>
          <div
            className="journey-lines"
            role="log"
            ref={log}
            onScroll={(event) => {
              positions.current[expanded ? 'expanded' : 'compact'] = event.currentTarget.scrollTop;
            }}
          >
            {lines.slice(expanded ? 0 : play ? -2 : -4).map(([name, text], index) => (
              <div key={index}>
                <b data-speaker={name}>{name}</b> {text}
              </div>
            ))}
            {expanded && (
              <Button
                disabled={opening}
                onClick={() => {
                  props.setDraft(draft || 'Re: ' + selected.title + ' ');
                  field.current?.focus();
                }}
              >
                Reply
              </Button>
            )}
          </div>
          {parent && (
            <Button onClick={() => props.select(parent.id)}>
              Return to {parent.assistant} · {parent.title}
            </Button>
          )}
          {failed && <span role="alert">Not sent. Edit your message and try again.</span>}
          {file && <Button onClick={() => attach({ ...attachments, [id]: '' })}>Remove {file}</Button>}
          <form
            onSubmit={(e) => {
              e.preventDefault();
              send();
            }}
          >
            <Button
              ref={trigger}
              type="button"
              aria-label="Actions"
              aria-expanded={!!action}
              disabled={opening}
              onClick={dismiss}
            >
              <PlusIcon />
            </Button>
            <input
              ref={field}
              disabled={opening}
              aria-label={'Message ' + recipient}
              placeholder={'Message ' + recipient}
              value={draft}
              onChange={(event) => {
                fail(false);
                props.setDraft(event.target.value);
              }}
              onFocus={() => focus(true)}
              onBlur={() => focus(false)}
              onKeyDown={(e) => {
                if (e.key === 'Enter' && e.nativeEvent.isComposing) e.preventDefault();
              }}
            />
            <Button type="submit" disabled={!enabled} aria-label={selected.running ? 'Queue message' : 'Send'}>
              <SendIcon />
            </Button>
            {selected.running && (
              <Button type="button" disabled={opening} aria-label="Stop" onClick={() => props.setRunning(false)}>
                <StopIcon />
              </Button>
            )}
          </form>
        </section>
      )}
      {action &&
        !panel &&
        selected &&
        (action === 'Actions' ? (
          <dialog
            open
            ref={wheel}
            aria-label="Actions"
            className="journey-modal"
            style={{
              bottom: Math.min(dockHeight + 206 + (parent ? 50 : 0) + (file ? 50 : 0), props.height - 322),
              left: 8,
            }}
          >
            <div className="journey-wheel">
              {petals.map(([title, Icon]) => (
                <Button key={title} onClick={() => setAction(title)}>
                  <Icon />
                  {title}
                </Button>
              ))}
              <Button aria-label="Close actions" onClick={dismiss}>
                <CloseIcon />
              </Button>
            </div>
          </dialog>
        ) : (
          <Modal label={action} back={dismiss}>
            <Button onClick={dismiss}>Back</Button>
            <h2>{action}</h2>
            {action === 'Attach' && (
              <Button
                onClick={() => {
                  attach({ ...attachments, [id]: 'Camp.png' });
                  focusAfterClose.current = true;
                  setAction(null);
                }}
              >
                Attach Camp.png
              </Button>
            )}
            {action === 'Voice' && <Button disabled>Voice unavailable</Button>}
            {action === 'Audience' && <p>Only {recipient} receives this message.</p>}
            {action === 'Run' && (
              <>
                <Button disabled={!enabled} onClick={send}>
                  {selected.running ? 'Queue message' : 'Send'}
                </Button>
                <Button onClick={() => props.open('queue', id)}>Queue</Button>
                <Button onClick={() => props.open('tools', id)}>More tools</Button>
              </>
            )}
          </Modal>
        ))}
      <Panels {...props} />
    </>
  );
}
