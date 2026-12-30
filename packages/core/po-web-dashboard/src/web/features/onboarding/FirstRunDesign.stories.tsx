import {
  AlertIcon,
  Badge,
  Button,
  CheckIcon,
  CloseIcon,
  EmptyState,
  HandIcon,
  Input,
  Label,
  LockIcon,
  Panel,
  PlusIcon,
  RadioGroup,
  RadioGroupItem,
  SendIcon,
  Spinner,
  Textarea,
} from '@agimon-ai/po-web-components';
import { type ReactNode, useState } from 'react';

import { storyTheme } from '../../components/Story.fixture.tsx';
import { LanguagePicker } from './LanguagePicker';

/*
 * Target for the shorter first run (board: artifact canvas/po-onboarding-v2, then the person's
 * notes on the real-flow recording): two steps with a stepper at the bottom. Connect a model, or
 * skip it for later, then the default Po's first chat with Help mode on. What first run left out
 * waits in a "Finish setting up" checklist in that chat, not in Settings. Pure compositions of
 * shared primitives; nothing here is wired.
 *
 * Capability gaps, not yet in any host contract:
 * - A person-level "ask before sending, sharing or deleting" policy (FirstAsk, the rose chip).
 * - Knowing whether Po can read local files, which picks the featured starter.
 */

const avatar = new URL('./avatars/po.png', import.meta.url).href;

const LOCALES = [
  { name: 'vi', nativeLabel: 'Tiếng Việt' },
  { name: 'zh-CN', nativeLabel: '简体中文' },
];

interface Provider {
  id: string;
  name: string;
  note: string;
  /** How the jade button connects: a browser sign-in, or a pasted key. */
  method: 'browser' | 'key';
  /** A browser provider that also takes a key offers "Use an API key instead". */
  acceptsKey: boolean;
}

const PROVIDERS: readonly Provider[] = [
  {
    id: 'anthropic',
    name: 'Anthropic',
    note: 'Claude Pro, Max, Team or Enterprise',
    method: 'browser',
    acceptsKey: true,
  },
  { id: 'openai-codex', name: 'OpenAI', note: 'ChatGPT Plus, Pro or Team', method: 'browser', acceptsKey: true },
  { id: 'github-copilot', name: 'GitHub Copilot', note: 'Your Copilot plan', method: 'browser', acceptsKey: false },
  { id: 'google', name: 'Google', note: 'A Gemini API key', method: 'key', acceptsKey: true },
  { id: 'openrouter', name: 'OpenRouter', note: 'Many models with one key', method: 'key', acceptsKey: true },
];

function Frame({ children, language = true }: { children: ReactNode; language?: boolean }) {
  return (
    <div className="flex h-screen w-screen flex-col bg-po-bg font-sans text-po-text">
      {language ? <LanguagePicker locales={LOCALES} /> : null}
      {children}
    </div>
  );
}

function Dark({ children }: { children: ReactNode }) {
  return <div style={storyTheme('dark')}>{children}</div>;
}

type ModelPhase = 'choose' | 'waiting' | 'unfinished' | 'failed' | 'connected';

/** Step 1: pick the AI the person already has. The jade button matches how that provider connects. */
function ConnectModel({
  initialId = 'anthropic',
  phase = 'choose',
  keyMode = false,
  keyValue = '',
  keyRejected = false,
}: {
  initialId?: string;
  phase?: ModelPhase;
  keyMode?: boolean;
  keyValue?: string;
  keyRejected?: boolean;
}) {
  const [selectedId, setSelectedId] = useState(initialId);
  const [usingKey, setUsingKey] = useState(keyMode);
  const provider = PROVIDERS.find((candidate) => candidate.id === selectedId) ?? PROVIDERS[0]!;
  const askKey = provider.method === 'key' || usingKey;
  const locked = phase === 'waiting' || phase === 'connected';
  return (
    <Frame>
      <div
        data-testid="onboarding-model"
        className="flex min-h-0 flex-1 items-center justify-center overflow-y-auto px-4 py-10"
      >
        <section className="flex w-full max-w-xl flex-col gap-6">
          <header className="flex flex-col gap-1.5 text-center">
            <h1 className="text-xl font-semibold text-po-hi">Connect a model</h1>
            <p className="text-base text-po-dim">Po thinks with an AI account or key you already have. Pick yours.</p>
          </header>
          <RadioGroup
            aria-label="Model provider"
            value={selectedId}
            onValueChange={(id) => {
              setSelectedId(id);
              setUsingKey(false);
            }}
            disabled={locked}
            className="flex flex-col gap-2"
          >
            {PROVIDERS.map((item) => (
              <label
                key={item.id}
                htmlFor={`first-run-provider-${item.id}`}
                className={`flex cursor-pointer items-center gap-3 rounded-lg border px-4 py-3 transition-colors ${
                  item.id === selectedId
                    ? 'border-po-selected bg-po-selected/5'
                    : 'border-po-border-soft hover:border-po-green/50'
                }`}
              >
                <span className="flex min-w-0 flex-1 flex-col">
                  <span className="text-base font-semibold text-po-hi">{item.name}</span>
                  <span className="text-sm text-po-dim">{item.note}</span>
                </span>
                <RadioGroupItem id={`first-run-provider-${item.id}`} value={item.id} />
              </label>
            ))}
          </RadioGroup>
          <Button variant="ghost" size="sm" className="self-start" disabled={locked}>
            Show every provider
          </Button>

          {askKey && phase !== 'connected' ? (
            <div className="flex flex-col gap-1.5">
              <Label htmlFor="first-run-key">{provider.name} API key</Label>
              <Input
                id="first-run-key"
                type="password"
                defaultValue={keyValue}
                aria-invalid={keyRejected || undefined}
                aria-describedby={keyRejected ? 'first-run-key-error' : undefined}
                autoComplete="off"
              />
              {keyRejected ? (
                <p id="first-run-key-error" className="text-sm text-po-red">
                  {`${provider.name} didn't accept that key. Check it and paste it again.`}
                </p>
              ) : null}
            </div>
          ) : null}

          {phase === 'waiting' ? (
            <Panel className="flex flex-col gap-3 p-4" aria-live="polite">
              <span className="flex items-center gap-2 text-base text-po-hi">
                <Spinner label="Waiting" className="size-4" />
                Waiting for you to finish signing in
              </span>
              <span className="text-sm text-po-dim">
                {`${provider.name} opened in your browser. Come back here when it says you're done.`}
              </span>
              <div className="flex flex-wrap items-center gap-3">
                <Button variant="outline" size="md">
                  Cancel
                </Button>
                <Button variant="link" size="sm">
                  Open the sign-in page again
                </Button>
              </div>
            </Panel>
          ) : null}

          {phase === 'unfinished' ? (
            <p role="status" className="text-sm text-po-dim">
              {"The sign-in didn't finish, so nothing changed. Try again whenever you like."}
            </p>
          ) : null}

          {phase === 'failed' ? (
            <p role="alert" className="flex items-start gap-2 text-sm text-po-text">
              <AlertIcon aria-hidden className="mt-0.5 size-4 shrink-0 text-po-red" />
              {`Couldn't connect to ${provider.name}. Po will keep your choice, so you can try again.`}
            </p>
          ) : null}

          {phase === 'connected' ? (
            <p role="status" className="flex items-center justify-center gap-2 text-base text-po-hi">
              <CheckIcon aria-hidden className="size-4 text-po-green" />
              {provider.name} is connected. Opening your first chat…
            </p>
          ) : phase === 'waiting' ? null : (
            <div className="flex flex-col gap-3">
              <div className="flex flex-wrap items-center gap-3">
                <Button variant="primary" size="lg" data-testid="onboarding-connect">
                  {askKey ? `Connect ${provider.name}` : `Sign in with ${provider.name}`}
                </Button>
                {provider.method === 'browser' && provider.acceptsKey ? (
                  <Button variant="link" size="sm" onClick={() => setUsingKey(!usingKey)}>
                    {usingKey ? 'Sign in with my plan instead' : 'Use an API key instead'}
                  </Button>
                ) : null}
              </div>
              <span className="flex items-center gap-1.5 text-sm text-po-dim">
                <LockIcon aria-hidden className="size-3.5" />
                {askKey
                  ? 'Your key stays on this computer.'
                  : `${provider.name} opens in your browser. Your sign-in stays on this computer.`}
              </span>
            </div>
          )}
          <StepFooter current={0}>
            {locked ? null : (
              <Button variant="ghost" size="sm">
                Skip for now
              </Button>
            )}
          </StepFooter>
        </section>
      </div>
    </Frame>
  );
}

/** The step count under each first-run step, with the way past it on the right. */
function StepFooter({ current, children }: { current: 0 | 1; children?: ReactNode }) {
  return (
    <footer className="flex items-center justify-between gap-3 border-t border-po-border-soft pt-4">
      <div className="flex items-center gap-2 text-sm text-po-dim">
        <ol aria-label="Setup steps" className="flex gap-1.5">
          {[0, 1].map((index) => (
            <li
              key={index}
              aria-current={index === current ? 'step' : undefined}
              className={`size-1.5 rounded-full ${index <= current ? 'bg-po-selected' : 'bg-po-border-soft'}`}
            />
          ))}
        </ol>
        {`Step ${current + 1} of 2`}
        {current === 0 ? (
          <span className="hidden sm:inline">{'· You can connect a model later in Settings.'}</span>
        ) : null}
      </div>
      {children}
    </footer>
  );
}

/** Stand-in for the host's session page so the welcome is judged in place; the real page keeps its own rail. */
function SessionShell({ children, composer = true }: { children: ReactNode; composer?: boolean }) {
  return (
    <div className="flex min-h-0 flex-1">
      <aside className="hidden w-64 shrink-0 flex-col gap-4 border-r border-po-border-soft bg-po-panel p-4 sm:flex">
        <span className="px-2 text-xl font-semibold text-po-hi">Po</span>
        <Button variant="outline" size="lg" className="justify-start">
          <PlusIcon className="size-3.5" />
          New session
        </Button>
        <div className="flex items-center gap-3 rounded-lg bg-po-selected/10 px-2 py-2">
          <img src={avatar} alt="" aria-hidden="true" className="size-9 shrink-0 rounded-full" />
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-base font-semibold text-po-hi">Po</span>
            <span className="text-sm text-po-dim">Just now</span>
          </span>
        </div>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-h-0 flex-1 overflow-y-auto">{children}</div>
        {composer ? (
          <div className="px-6 pb-6">
            <div className="flex items-end gap-2 rounded-lg border border-po-border bg-po-panel p-3">
              <Textarea
                aria-label="Message Po"
                placeholder="Tell Po what you'd like done…"
                className="min-h-10 flex-1 resize-none border-0 bg-transparent p-1 focus-visible:ring-0"
              />
              <Button variant="primary" size="icon-md" aria-label="Send" disabled>
                <SendIcon className="size-4" />
              </Button>
            </div>
          </div>
        ) : null}
      </main>
    </div>
  );
}

function Starter({ title, detail, featured = false }: { title: string; detail?: string; featured?: boolean }) {
  return (
    <Button
      variant="outline"
      size="card"
      className={`flex-row items-center gap-3 bg-po-panel px-3 py-2 ${featured ? 'border-po-selected' : ''}`}
    >
      <span className="flex min-w-0 flex-1 flex-col">
        <span className="text-base text-po-hi">{title}</span>
        {detail === undefined ? null : <span className="text-sm text-po-dim">{detail}</span>}
      </span>
      <SendIcon aria-hidden className="size-3.5 shrink-0 text-po-faint" />
    </Button>
  );
}

/**
 * Step 2: the default Po's first chat. One safe, read-only starter leads when Po can read this
 * computer's files. What first run left out waits in the checklist below, never blocking.
 */
function FirstChatView({ localFiles = true, modelSkipped = false }: { localFiles?: boolean; modelSkipped?: boolean }) {
  return (
    <Frame language={false}>
      <SessionShell>
        <EmptyState
          data-testid="first-session-welcome"
          size="page"
          surface="plain"
          title={
            <span className="flex flex-col items-center gap-4">
              <img src={avatar} alt="" aria-hidden="true" className="size-20 shrink-0 rounded-full" />
              <span className="text-2xl">{"Hi, I'm Po."}</span>
            </span>
          }
          description="Ask me anything, about your work or about Po itself. Here's a safe place to start:"
        >
          <div className="mt-2 flex w-full max-w-xl flex-col gap-1.5">
            {localFiles ? (
              <>
                <Starter
                  featured
                  title="Preview a cleanup plan for my Downloads folder"
                  detail="Po only looks. Nothing is moved or deleted."
                />
                <Starter title="What can you do on this computer?" />
              </>
            ) : (
              <>
                <Starter
                  featured
                  title="Help me plan my week"
                  detail="Po only suggests. Nothing changes until you say so."
                />
                <Starter title="What can you do for me?" />
              </>
            )}
            <Starter title={localFiles ? 'Help me plan my week' : 'Explain how Po works'} />
          </div>
          <div className="mt-1 flex flex-wrap items-center justify-center gap-2">
            <Badge tone="green" size="sm">
              <CheckIcon aria-hidden className="size-3" />
              Help mode is on
            </Badge>
            <Badge tone="magenta" size="sm">
              <HandIcon aria-hidden className="size-3" />
              Asks before sending, sharing or deleting
            </Badge>
          </div>
          <SetupChecklist modelSkipped={modelSkipped} />
        </EmptyState>
      </SessionShell>
    </Frame>
  );
}

/** Step 3: the first time an action needs the person, the ask explains the default once, in place. */
function FirstAskView() {
  return (
    <Frame language={false}>
      <SessionShell>
        <div className="mx-auto flex w-full max-w-2xl flex-col gap-4 px-6 py-8">
          <p className="self-end rounded-lg bg-po-selected/10 px-4 py-2 text-base text-po-hi">
            Email Sam the Q4 numbers
          </p>
          <div className="flex items-start gap-3">
            <img src={avatar} alt="" aria-hidden="true" className="size-8 shrink-0 rounded-full" />
            <p className="text-base text-po-text">I drafted the email. Here it is.</p>
          </div>
          <Panel
            data-testid="first-ask"
            aria-label="One thing would like your eye"
            className="ml-11 flex flex-col gap-4 border-po-edge-magenta bg-po-tint-magenta p-4"
          >
            <div className="flex flex-col gap-1">
              <div className="flex items-center gap-2 text-po-magenta">
                <HandIcon aria-hidden className="size-5 shrink-0" />
                <h2 className="text-base font-semibold text-po-hi">
                  {"One thing would like your eye, whenever you're ready"}
                </h2>
              </div>
              <p className="text-sm text-po-dim">Po asks before sending anything as you.</p>
            </div>
            <dl className="grid grid-cols-[auto_minmax(0,1fr)] gap-x-4 gap-y-1 rounded-md border border-po-border-soft bg-po-bg p-3 text-sm">
              <dt className="text-po-dim">To</dt>
              <dd className="text-po-hi">sam@acme.com</dd>
              <dt className="text-po-dim">Subject</dt>
              <dd className="text-po-hi">Q4 numbers</dd>
              <dd className="col-span-2 pt-2 text-po-text">Hi Sam, here are the Q4 numbers you asked for…</dd>
            </dl>
            <div className="flex flex-wrap items-center gap-2">
              <Button variant="primary" size="md">
                Send it
              </Button>
              <Button variant="outline" size="md">
                Edit first
              </Button>
              <Button variant="ghost" size="md">
                Keep as draft
              </Button>
            </div>
            <p className="text-sm text-po-dim">
              This is your setting. Change which actions need your approval in Settings, Approvals.
            </p>
          </Panel>
        </div>
      </SessionShell>
    </Frame>
  );
}

/** One checklist line: done ones carry a jade check, open ones the step that finishes them. */
function ChecklistRow({
  title,
  detail,
  done = false,
  action,
  ask = false,
}: {
  title: string;
  detail: string;
  done?: boolean;
  action?: string;
  /** A gentle ask from Po (rose), not an error: Po needs it before it can answer. */
  ask?: boolean;
}) {
  return (
    <li className="flex items-center gap-3 px-3 py-2.5">
      <span
        aria-hidden
        className={`flex size-5 shrink-0 items-center justify-center rounded-full border ${
          done ? 'border-po-green bg-po-green text-po-bg' : ask ? 'border-po-magenta' : 'border-po-border'
        }`}
      >
        {done ? <CheckIcon className="size-3" /> : null}
      </span>
      <span className="flex min-w-0 flex-1 flex-col text-left">
        <span className={`text-base ${done ? 'text-po-dim' : 'text-po-hi'}`}>{title}</span>
        <span className={`text-sm ${ask ? 'text-po-magenta' : 'text-po-dim'}`}>{detail}</span>
      </span>
      {action === undefined ? null : (
        <Button variant="outline" size="sm">
          {action}
        </Button>
      )}
    </li>
  );
}

/** Finish setting up: what first run left out, in the first chat. Nothing here blocks Po, and it can be hidden. */
function SetupChecklist({ modelSkipped }: { modelSkipped: boolean }) {
  return (
    <Panel data-testid="setup-checklist" className="mt-2 w-96 max-w-full overflow-hidden p-0">
      <header className="flex items-center justify-between gap-2 border-b border-po-border-soft py-2 pr-1.5 pl-3">
        <span className="text-sm font-semibold text-po-hi">
          {`Finish setting up · ${modelSkipped ? 0 : 1} of 3 done`}
        </span>
        <Button variant="ghost" size="icon" aria-label="Hide the checklist">
          <CloseIcon className="size-3.5" />
        </Button>
      </header>
      <ul className="divide-y divide-po-border-soft">
        {modelSkipped ? (
          <ChecklistRow title="Connect a model" detail="Po needs one before it can answer." action="Connect" ask />
        ) : (
          <ChecklistRow title="Model connected" detail="Po thinks with Claude." done />
        )}
        <ChecklistRow title="Who works with you" detail="Add Personal Po, Dev Po and others." action="Choose" />
        <ChecklistRow title="What Po calls you" detail="Po can greet you by name." action="Add name" />
      </ul>
    </Panel>
  );
}

const meta = {
  title: 'Web/Onboarding/First run design',
  component: ConnectModel,
  tags: ['style-system', 'mockup'],
};
export default meta;

/** Connect a model: five providers in view, the jade button signs in with the selected one. */
export const Playground = { render: () => <ConnectModel /> };

/** A key-only provider: the jade button connects with the key, and there is no browser sign-in. */
export const ConnectModelWithKey = { render: () => <ConnectModel initialId="google" /> };

/** The browser sign-in is open; Po waits without a dialog and offers the page again. */
export const ConnectModelWaiting = { render: () => <ConnectModel phase="waiting" /> };

/** The person closed the browser or the sign-in expired: calm, nothing changed. */
export const ConnectModelUnfinished = { render: () => <ConnectModel phase="unfinished" /> };

/** The provider answered with an error: the one real failure here, with a red icon and plain text. */
export const ConnectModelFailed = { render: () => <ConnectModel phase="failed" /> };

/** A pasted key was refused: the fix sits beside the field and the typed key stays. */
export const ConnectModelKeyRejected = {
  render: () => <ConnectModel initialId="google" keyValue="AIza-not-a-real-key" keyRejected />,
};

/** Verified: setup moves on by itself, no Continue button. */
export const ConnectModelConnected = { render: () => <ConnectModel phase="connected" /> };

/** The first chat on a computer Po can read: a read-only starter leads, the checklist below. */
export const FirstChat = { render: () => <FirstChatView /> };

/** The first chat on Po Cloud or a team Po, where local files are not in reach. */
export const FirstChatCloud = { render: () => <FirstChatView localFiles={false} /> };

/** The person skipped the model: the first chat still opens, and the checklist asks for one first. */
export const FirstChatModelSkipped = { render: () => <FirstChatView localFiles={false} modelSkipped /> };

/** The first action that needs the person explains the approval default once, in place. */
export const FirstAsk = { render: () => <FirstAskView /> };

export const PlaygroundDark = { render: () => <Dark>{Playground.render()}</Dark> };
export const FirstChatDark = { render: () => <Dark>{FirstChat.render()}</Dark> };
export const FirstChatModelSkippedDark = { render: () => <Dark>{FirstChatModelSkipped.render()}</Dark> };
export const FirstAskDark = { render: () => <Dark>{FirstAsk.render()}</Dark> };
