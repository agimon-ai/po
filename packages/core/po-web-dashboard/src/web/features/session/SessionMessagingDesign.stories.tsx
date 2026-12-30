import {
  BookmarkPlusIcon,
  Button,
  Dialog,
  DialogBody,
  DialogContent,
  DialogDescription,
  DialogFooter,
  DialogHeader,
  DialogTitle,
  Dot,
  Kbd,
  ListIcon,
  LockIcon,
  MessageIcon,
  OptionLabel,
  OptionRow,
  PickerList,
  PlusIcon,
  SendIcon,
  Textarea,
} from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import { CollaborationComposer } from './CollaborationComposer.fixture.tsx';

/**
 * Design targets for involving another session from the composer: `@session:` suggestions and the
 * rendered mention (host), and the '+' menu's "Send to session…" with its dialog (po-session).
 * Static and deterministic: no stores, no network.
 */
const meta = { title: 'Web/Session/Session messaging design', tags: ['style-system'] };
export default meta;

function ComposerShell({ draft, children }: { draft: ReactNode; children?: ReactNode }) {
  return (
    <div className="relative w-[720px] max-w-full">
      {children}
      <div className="rounded-2xl border border-po-blue/60 bg-po-panel ring-2 ring-po-blue/10">
        <p className="min-h-16 px-4 pt-3 text-base text-po-text">{draft}</p>
        <div className="flex items-center gap-2 px-3 pb-3">
          <span className="grid size-7 place-items-center rounded-md text-po-dim">
            <PlusIcon className="size-4" />
          </span>
          <span className="flex-1" />
          <span className="grid size-8 place-items-center rounded-full bg-po-green text-po-on-selected">
            <SendIcon className="size-4" />
          </span>
        </div>
      </div>
    </div>
  );
}

// Rows lead with the name; `#<id>` tells apart twins sharing a name and workspace. Picking inserts
// `@session:jira-ticket` (or `@session:jira-ticket-e50000` for a twin), never a bare id.
const SUGGESTIONS = [
  { label: 'Jira ticket triage for the release train', detail: 'Session · po · running' },
  { label: 'jira-ticket', detail: 'Session · po · idle · #e50000' },
  { label: 'jira-ticket', detail: 'Session · po · stopped · #e51000' },
  { label: 'Jira sync', detail: 'Session · waiting for you' },
  { label: '@src/services/jira.ts', detail: undefined },
];

/** Typing `@` offers sessions first, beside files; each row leads with the session name. */
export const MentionSuggestions = {
  render: () => (
    <div className="flex min-h-screen w-screen flex-col items-center justify-end gap-6 bg-po-bg p-10 font-sans text-po-text">
      <ComposerShell
        draft={
          <>
            Tell @jira
            <span className="ml-px inline-block h-5 w-px translate-y-1 bg-po-hi" />
          </>
        }
      >
        <div className="absolute bottom-full left-0 mb-2 w-[420px] flex flex-col overflow-hidden rounded-md border border-po-border bg-po-panel shadow-xl">
          {SUGGESTIONS.map((item, index) => (
            <OptionRow
              key={`${item.label}${item.detail}`}
              density="compact"
              active={index === 0}
              className="w-full items-baseline gap-2.5 rounded-none px-3 py-1.5"
            >
              <span className="min-w-0 max-w-3/5 shrink-0 truncate text-base font-semibold text-po-hi">
                {item.label}
              </span>
              {item.detail ? (
                <OptionLabel density="compact" className="text-sm text-po-dim">
                  {item.detail}
                </OptionLabel>
              ) : null}
            </OptionRow>
          ))}
          <div className="flex min-h-[30px] items-center gap-1.5 border-t border-po-border-soft bg-po-deep px-3 py-1 text-sm text-po-dim">
            <Kbd>tab</Kbd> or <Kbd>enter</Kbd> completes · <Kbd>esc</Kbd> closes
          </div>
        </div>
      </ComposerShell>
    </div>
  ),
};

function SessionChip({ name }: { name: string }) {
  return (
    <span className="mx-0.5 inline-flex translate-y-px items-center gap-1 rounded-md border border-po-border bg-po-panel px-1.5 py-px align-baseline text-sm font-medium text-po-hi hover:border-po-blue/50">
      <MessageIcon aria-hidden className="size-3 text-po-dim" />
      {name}
    </span>
  );
}

/** In the sent message the reference shows the session's name; a click opens that session. */
export const RenderedMention = {
  render: () => (
    <div className="flex min-h-screen w-screen flex-col items-center justify-end gap-6 bg-po-bg p-10 font-sans text-po-text justify-start">
      <div className="flex w-[720px] max-w-full flex-col gap-4">
        <div className="self-end rounded-2xl bg-po-panel px-4 py-2.5 text-base text-po-text">
          Tell <SessionChip name="git" /> the release branch is cut, and ask <SessionChip name="Release notes" /> for
          the changelog.
        </div>
        <div className="flex gap-3 text-base text-po-text">
          <span className="grid size-8 shrink-0 place-items-center rounded-full bg-po-tint-green text-sm font-semibold text-po-green">
            PO
          </span>
          <p className="pt-1">
            Sent both. git will rebase onto the release branch; Release notes is drafting the changelog.
          </p>
        </div>
      </div>
    </div>
  ),
};

/** The '+' menu gains one row after the plugins' entries. */
export const ComposerMenu = {
  render: () => (
    <div className="flex min-h-screen w-screen flex-col items-center justify-end gap-6 bg-po-bg p-10 font-sans text-po-text">
      <ComposerShell draft="The release branch is cut, rebase onto it before you push.">
        <div className="absolute bottom-full left-0 mb-2 w-56 p-1.5 flex flex-col overflow-hidden rounded-md border border-po-border bg-po-panel shadow-xl">
          {[
            { icon: PlusIcon, label: 'File upload' },
            { icon: ListIcon, label: 'Queue message' },
            { icon: BookmarkPlusIcon, label: 'Prompt template' },
            { icon: LockIcon, label: 'Secret' },
            { icon: SendIcon, label: 'Send to session…' },
          ].map(({ icon: Icon, label }, index) => (
            <OptionRow
              key={label}
              density="compact"
              active={index === 4}
              className="w-full text-base font-medium text-po-text"
            >
              <Icon aria-hidden className="h-3 w-3 shrink-0" />
              <span className="min-w-0 flex-1 truncate text-left">{label}</span>
            </OptionRow>
          ))}
        </div>
      </ComposerShell>
    </div>
  ),
};

const SESSIONS = [
  { value: 'git', title: 'git', subtitle: 'sample-site · running', tone: 'green' as const },
  { value: 'network', title: 'network', subtitle: 'sample-site · idle', tone: 'neutral' as const },
  { value: 'release', title: 'Release notes', subtitle: 'docs · waiting for you', tone: 'magenta' as const },
  { value: 'cal', title: 'Calendar triage', subtitle: 'Home · idle', tone: 'neutral' as const },
];

function SendDialog({ error }: { error?: string }) {
  return (
    <Dialog open modal={false}>
      <DialogContent width="md" aria-describedby={undefined} onInteractOutside={(event) => event.preventDefault()}>
        <DialogHeader>
          <DialogTitle>Send to session</DialogTitle>
        </DialogHeader>
        <DialogBody className="flex flex-col gap-3">
          <DialogDescription>
            It reaches that session right away, in its current turn, as a message from you.
          </DialogDescription>
          <PickerList
            label="Sessions"
            items={SESSIONS.map(({ tone, ...item }) => ({
              ...item,
              lead: <Dot tone={tone} size="md" />,
            }))}
            value={['git']}
            filterable
            filterPlaceholder="Search sessions"
            onSelect={() => undefined}
            className="max-h-56 rounded-md border border-po-border"
          />
          <Textarea
            aria-label="Message"
            rows={3}
            defaultValue="The release branch is cut, rebase onto it before you push."
          />
          {error ? <p className="text-sm text-po-red">{error}</p> : null}
          <DialogFooter>
            <Button variant="outline" size="md">
              Cancel
            </Button>
            <Button variant="primary" size="md" className="gap-1.5">
              <SendIcon aria-hidden className="size-3.5" />
              Send to git
            </Button>
          </DialogFooter>
        </DialogBody>
      </DialogContent>
    </Dialog>
  );
}

/** The picker with the draft the person typed, ready to send. One jade action. */
export const SendToSession = {
  render: () => (
    <div className="flex min-h-screen w-screen flex-col items-center justify-end gap-6 bg-po-bg p-10 font-sans text-po-text">
      <SendDialog />
    </div>
  ),
};

/** A refused send keeps the text in the dialog and says why, in red. */
export const SendToSessionRefused = {
  render: () => (
    <div className="flex min-h-screen w-screen flex-col items-center justify-end gap-6 bg-po-bg p-10 font-sans text-po-text">
      <SendDialog error="git could not take the message: the session is restarting. Your text is kept; try again." />
    </div>
  ),
};
export const ElegantQuietPlusAndDestination = {
  tags: ['mockup'],
  render: () => <CollaborationComposer mode="quiet" />,
};
export const ComposerBusyArbitration = { tags: ['mockup'], render: () => <CollaborationComposer mode="busy" /> };
export const ComposerBlockingApprovalPeopleDock = {
  tags: ['mockup'],
  render: () => <CollaborationComposer mode="blocked" />,
};
export const ComposerPeopleOnlyDark = { tags: ['mockup'], render: () => <CollaborationComposer mode="people" dark /> };
