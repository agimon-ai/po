import {
  Button,
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuTrigger,
  LockIcon,
  PlusIcon,
  Textarea,
} from '@agimon-ai/po-web-components';
import { useState, type KeyboardEvent } from 'react';

import { storyTheme } from '../../components/Story.fixture.tsx';

const groups = [
  ['In this session', 'Priya Shah', '@Priya', 'Already has access'],
  [
    'Teammates (not in room)',
    'Sam Lee',
    '@Sam',
    "Can't see this session · Mentioning never grants access · No notification sent",
  ],
  ['Profiles', 'Release reviewer', '@reviewer', 'Ask once'],
  ['Sessions', 'Launch checklist', '@session:launch', 'Shares read access with the assistant'],
  ['Files', 'release-notes.md', '@release-notes.md', 'Workspace file'],
] as const;

type Mode = 'quiet' | 'busy' | 'blocked' | 'people' | 'mentions' | 'quote';
export function CollaborationComposer({ mode, dark = false }: { mode: Mode; dark?: boolean }) {
  const locked = mode === 'blocked' || mode === 'quote';
  const [people, setPeople] = useState(locked || mode === 'people');
  const [draft, setDraft] = useState(
    mode === 'mentions' || mode === 'quote' ? 'Please check with @' : 'Can we move the release to Thursday?',
  );
  const [active, setActive] = useState(0);
  const [dismissed, setDismissed] = useState(false);
  const [status, setStatus] = useState('');
  const [panel, setPanel] = useState('Approval');
  const [menu, setMenu] = useState(false);
  const query = draft.match(/(?:^|\s)@([^\s]*)$/)?.[1];
  const matches = groups.filter(([, name]) => name.toLowerCase().includes(query?.toLowerCase() ?? ''));
  const open = query !== undefined && !dismissed;
  const busy = mode === 'busy' && !people;
  const primary = people ? 'Send to people' : busy ? 'Queue after Priya' : 'Send';
  function pick(index: number) {
    const item = matches[index];
    if (!item) return;
    const token = people && item[0] === 'Sessions' ? item[1] : item[2];
    setDraft(draft.slice(0, draft.lastIndexOf('@')) + token + ' ');
    setDismissed(true);
  }
  function send(action: string) {
    if (!draft.trim()) return;
    if (people && action !== 'Send to people') {
      setStatus('This draft stays in People only.');
      return;
    }
    setStatus(action + ' · ' + draft);
    setDraft('');
    setDismissed(true);
  }
  function key(event: KeyboardEvent<HTMLTextAreaElement>) {
    if (event.nativeEvent.isComposing || event.keyCode === 229 || event.altKey || (event.ctrlKey && event.metaKey))
      return;
    if (event.metaKey || event.ctrlKey) {
      if (event.key === 'Enter') {
        event.preventDefault();
        send(event.shiftKey ? 'Send to people' : primary);
      }
      return;
    }
    if (event.shiftKey) return;
    if (open) {
      if (event.key === 'Escape') {
        event.preventDefault();
        setDismissed(true);
      }
      if (event.key === 'Enter') {
        event.preventDefault();
        pick(active);
      }
      if (matches.length && (event.key === 'ArrowDown' || event.key === 'ArrowUp')) {
        event.preventDefault();
        const next = (active + (event.key === 'ArrowDown' ? 1 : -1) + matches.length) % matches.length;
        setActive(next);
        event.currentTarget.ownerDocument.getElementById('mention-' + next)?.scrollIntoView({ block: 'nearest' });
      }
    } else if (event.key === 'Enter') {
      event.preventDefault();
      send(primary);
    }
  }
  return (
    <main
      style={storyTheme(dark ? 'dark' : 'light')}
      className="flex min-h-screen flex-col items-center justify-end bg-po-bg px-4 py-8 font-sans text-base text-po-text"
    >
      <section className="w-full max-w-2xl space-y-4">
        {mode === 'blocked' && (
          <div className="space-y-3 rounded-xl border border-po-border bg-po-panel p-4">
            <div className="flex gap-1">
              {['Approval', 'Prompt', 'Lock'].map((name) => (
                <Button
                  key={name}
                  size="sm"
                  variant={panel === name ? 'outline' : 'ghost'}
                  aria-pressed={panel === name}
                  onClick={() => setPanel(name)}
                >
                  {name}
                </Button>
              ))}
            </div>
            <h2 className="text-lg font-semibold">
              {panel === 'Approval'
                ? 'Waiting for an owner to approve publishing'
                : panel === 'Prompt'
                  ? 'Priya needs to choose a release date'
                  : 'Assistant locked by Priya'}
            </h2>
            <p>Assistant replies are paused. You can still message the team.</p>
          </div>
        )}
        {mode === 'busy' && (
          <div className="flex flex-wrap items-center gap-3">
            <span className="rounded-full bg-po-blue/10 px-3 py-1 text-po-blue">Replying to Priya</span>
            <span>Checking the release calendar…</span>
          </div>
        )}
        {mode === 'quote' && (
          <blockquote className="border-l-2 border-po-border pl-3">
            Priya · People only · Hidden from assistants
            <p className="text-lg">Hold the announcement until legal signs off.</p>
          </blockquote>
        )}
        {open && (
          <div
            id="mentions"
            role="listbox"
            aria-label="Mention"
            className="max-h-128 overflow-auto rounded-xl border border-po-border bg-po-panel p-2 shadow-lg"
          >
            {!matches.length && <p className="p-3">No matches. Press Escape to keep writing.</p>}
            {matches.map(([label, name, , hint], i) => (
              <div role="group" aria-label={label} key={label}>
                <div className="px-3 pt-2 font-semibold">{label}</div>
                <div
                  role="option"
                  id={'mention-' + i}
                  aria-selected={active === i}
                  onMouseDown={(e) => e.preventDefault()}
                  onClick={() => pick(i)}
                  className="cursor-pointer rounded-lg px-3 py-2 hover:bg-po-bg aria-selected:bg-po-selected aria-selected:text-po-on-selected"
                >
                  <span className="mr-3 text-lg">{name}</span>
                  {people && label === 'Sessions'
                    ? 'Plain text only · No access shared'
                    : people && label === 'Profiles'
                      ? 'Plain text only'
                      : hint}
                </div>
              </div>
            ))}
          </div>
        )}
        <div className="space-y-2 rounded-2xl border border-po-border bg-po-panel p-3 shadow-sm focus-within:border-po-blue">
          {people && (
            <div className="flex items-center gap-2 px-2 font-medium">
              <LockIcon className="size-4" />
              People only · Hidden from assistants
            </div>
          )}
          <Textarea
            variant="bare"
            aria-label="Message"
            aria-controls={open ? 'mentions' : undefined}
            aria-activedescendant={open && matches.length ? 'mention-' + active : undefined}
            rows={2}
            className="w-full text-lg"
            value={draft}
            placeholder="Write a message or type @"
            onChange={(e) => {
              setDraft(e.target.value);
              setDismissed(false);
              setActive(0);
            }}
            onKeyDown={key}
          />
          <div className="flex flex-wrap items-center gap-2">
            <DropdownMenu open={menu} onOpenChange={setMenu}>
              <DropdownMenuTrigger asChild>
                <Button variant="ghost" aria-label="Message actions">
                  <PlusIcon className="size-4" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent style={storyTheme(dark ? 'dark' : 'light')} side="top" align="start">
                {['File upload', 'Queue message', 'Prompt template', 'Secret', 'Send to session…'].map((name) => (
                  <DropdownMenuItem
                    key={name}
                    disabled={people && (name === 'Send to session…' || name === 'Queue message')}
                    onSelect={() => {
                      if (name === 'Prompt template') {
                        setDraft(draft + ' Summarize the risks and next steps.');
                        setDismissed(true);
                      } else if (name === 'Queue message') send('Queued');
                      else
                        setStatus(
                          name === 'File upload'
                            ? 'Attached release-notes.md'
                            : name === 'Secret'
                              ? 'Secret reference added'
                              : 'Choose a session · Launch checklist',
                        );
                    }}
                  >
                    {name}
                  </DropdownMenuItem>
                ))}
              </DropdownMenuContent>
            </DropdownMenu>
            <Button
              className="rounded-full"
              variant="outline"
              disabled={locked}
              onClick={() => {
                if (people && draft) {
                  setStatus('Clear this protected draft before switching to the assistant.');
                  return;
                }
                setPeople(!people);
              }}
            >
              {people ? 'People only' : 'Assistant + people'}
            </Button>
            <div className="ml-auto flex flex-wrap items-center justify-end gap-1">
              {busy && (
                <>
                  <Button variant="ghost" disabled={!draft.trim()} onClick={() => send("Added to Priya's reply")}>
                    Add to Priya's reply
                  </Button>
                  <Button variant="ghost" onClick={() => setPeople(true)}>
                    People only
                  </Button>
                </>
              )}
              <Button variant="primary" disabled={!draft.trim()} onClick={() => send(primary)}>
                {primary}
              </Button>
            </div>
          </div>
        </div>
        <p role="status" className="break-words px-2">
          {status ||
            (open
              ? '↑ ↓ Navigate · Enter Choose · Esc Close'
              : locked
                ? 'This draft stays in People only.'
                : 'Shift + Enter for a new line')}
        </p>
      </section>
    </main>
  );
}
