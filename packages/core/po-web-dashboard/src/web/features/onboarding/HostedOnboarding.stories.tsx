import { Button, PlusIcon, SendIcon, Textarea } from '@agimon-ai/po-web-components';
import { type ReactNode, useState } from 'react';

import { ChoosePoStep } from '../../components/ChoosePoStep';
import { FirstSessionWelcome as Welcome } from '../../components/FirstSessionWelcome';
import { storyTheme } from '../../components/Story.fixture.tsx';
import { STARTER_POS, type StarterPo } from '../../lib/starterPos';
import { AboutYouStep } from './HostedOnboarding';
import { LanguagePicker } from './LanguagePicker';
import { OnboardingLoadingStep, OnboardingModelStep } from './OnboardingSteps';

/*
 * First run for every new Po: choose your Po, optionally say who you are, then meet them in the
 * first session with Help mode already on. Renders the real steps with story-local avatars.
 */

type Assistant = StarterPo;

// The app serves the pandas from the web client's public folder; the story bundles its own copies.
const assistants: readonly Assistant[] = STARTER_POS.map((po) => ({
  ...po,
  avatar: new URL(`./avatars/${po.avatar.slice(po.avatar.lastIndexOf('/') + 1)}`, import.meta.url).href,
}));

const devPo = assistants.find((assistant) => assistant.id === 'coding') ?? assistants[0]!;
const salesPo = assistants.find((assistant) => assistant.id === 'sales') ?? assistants[0]!;

const noop = (): void => undefined;

/** A language pack a computer contributes, so the picker shows more than English. */
const LOCALES = [
  { name: 'vi', nativeLabel: 'Tiếng Việt' },
  { name: 'zh-CN', nativeLabel: '简体中文' },
];

/** The first session is the ordinary session page, so only the onboarding steps carry the language switch. */
function Frame({ children, language = true }: { children: ReactNode; language?: boolean }) {
  return (
    <div className="flex h-screen w-screen flex-col bg-po-bg font-sans text-po-text">
      {language ? <LanguagePicker locales={LOCALES} /> : null}
      {children}
    </div>
  );
}

/** The shipped dark theme around any story below. */
function Dark({ children }: { children: ReactNode }) {
  return <div style={storyTheme('dark')}>{children}</div>;
}

function Face({ avatar, className = 'size-12' }: { avatar: string; className?: string }) {
  return <img src={avatar} alt="" aria-hidden="true" className={`shrink-0 rounded-full ${className}`} />;
}

function ChooseAssistant({
  settingUpId,
  failed,
  onChoose,
}: {
  settingUpId?: string;
  failed?: { id: string; error: string };
  onChoose: (assistant: Assistant) => void;
}) {
  return (
    <ChoosePoStep
      pos={assistants}
      {...(settingUpId === undefined ? {} : { settingUpId })}
      {...(failed === undefined ? {} : { failed })}
      onChoose={onChoose}
    />
  );
}

function FirstSession(props: { assistant: Assistant; name: string; interests: string; onAsk: (ask: string) => void }) {
  return <Welcome po={props.assistant} name={props.name} interests={props.interests} onAsk={props.onAsk} />;
}

/**
 * Story-only stand-in for the host's session page, so the welcome is judged in place: the rail
 * with the new session, the empty conversation, and the composer. The real page keeps its own
 * rail and composer; only the welcome card would fill the empty-state region.
 */
function SessionShell({ assistant, children }: { assistant: Assistant; children: ReactNode }) {
  return (
    <div className="flex min-h-0 flex-1">
      <aside className="hidden w-64 shrink-0 flex-col gap-4 border-r border-po-border-soft bg-po-panel p-4 sm:flex">
        <span className="px-2 text-xl font-semibold text-po-hi">Po</span>
        <Button variant="outline" size="lg" className="justify-start">
          <PlusIcon className="size-3.5" />
          New session
        </Button>
        <div className="flex items-center gap-3 rounded-lg bg-po-selected/10 px-2 py-2">
          <Face avatar={assistant.avatar} className="size-9" />
          <span className="flex min-w-0 flex-col">
            <span className="truncate text-base font-semibold text-po-hi">{assistant.name}</span>
            <span className="text-sm text-po-dim">Just now</span>
          </span>
        </div>
      </aside>
      <main className="flex min-w-0 flex-1 flex-col">
        <div className="flex min-h-0 flex-1 overflow-y-auto">{children}</div>
        <div className="px-6 pb-6">
          <div className="flex items-end gap-2 rounded-lg border border-po-border bg-po-panel p-3">
            <Textarea
              aria-label={`Message ${assistant.name}`}
              placeholder={`Tell ${assistant.name} what you'd like done…`}
              className="min-h-10 flex-1 resize-none border-0 bg-transparent p-1 focus-visible:ring-0"
            />
            <Button variant="primary" size="icon-md" aria-label="Send" disabled>
              <SendIcon className="size-4" />
            </Button>
          </div>
        </div>
      </main>
    </div>
  );
}

/** The whole journey, clickable: choose a Po, optionally say who you are, land in the first session. */
function Flow() {
  const [assistant, setAssistant] = useState<Assistant | null>(null);
  const [finished, setFinished] = useState(false);
  const [name, setName] = useState('');
  const [interests, setInterests] = useState('');
  return (
    <Frame>
      {assistant === null ? (
        <ChooseAssistant onChoose={setAssistant} />
      ) : finished ? (
        <SessionShell assistant={assistant}>
          <FirstSession assistant={assistant} name={name.trim()} interests={interests} onAsk={noop} />
        </SessionShell>
      ) : (
        <AboutYouStep
          po={assistant}
          name={name}
          interests={interests}
          onNameChange={setName}
          onInterestsChange={setInterests}
          onBack={() => setAssistant(null)}
          onContinue={() => setFinished(true)}
        />
      )}
    </Frame>
  );
}

function About({
  name = '',
  interests = '',
  busy,
  error,
}: {
  name?: string;
  interests?: string;
  busy?: boolean;
  error?: string;
}) {
  return (
    <Frame>
      <AboutYouStep
        po={devPo}
        name={name}
        interests={interests}
        {...(busy === undefined ? {} : { busy })}
        {...(error === undefined ? {} : { error })}
        onNameChange={noop}
        onInterestsChange={noop}
        onBack={noop}
        onContinue={noop}
      />
    </Frame>
  );
}

const INTERESTS = 'Shipping my side project, TypeScript, running.';

function Session({
  assistant = devPo,
  name = 'Alex',
  interests = INTERESTS,
}: {
  assistant?: Assistant;
  name?: string;
  interests?: string;
}) {
  return (
    <Frame language={false}>
      <SessionShell assistant={assistant}>
        <FirstSession assistant={assistant} name={name} interests={interests} onAsk={noop} />
      </SessionShell>
    </Frame>
  );
}

const meta = {
  title: 'Web/Onboarding/Hosted sign-up',
  component: Flow,
  tags: ['style-system', 'mockup'],
};
export default meta;

/** Step 1 of 2, and the start of the clickable journey. */
export const Playground = { render: () => <Flow /> };

/** The person clicked Dev Po: its card says so and the others wait. */
export const ChooseBotSettingUp = {
  render: () => (
    <Frame>
      <ChooseAssistant settingUpId="coding" onChoose={noop} />
    </Frame>
  ),
};

/** Setting up failed: the failed card says why, and every Po can be clicked again. */
export const ChooseBotFailed = {
  render: () => (
    <Frame>
      <ChooseAssistant
        failed={{ id: 'coding', error: "Dev Po couldn't get ready. Nothing was changed, so click to try again." }}
        onChoose={noop}
      />
    </Frame>
  ),
};

/** Step 2 of 2 with nothing typed: Continue still works, because both fields are optional. */
export const AboutYouEmpty = { render: () => <About /> };

export const AboutYouFilled = { render: () => <About name="Alex" interests={INTERESTS} /> };

export const AboutYouSaving = { render: () => <About name="Alex" interests={INTERESTS} busy /> };

export const AboutYouFailed = {
  render: () => (
    <About
      name="Alex"
      interests={INTERESTS}
      error="Dev Po couldn't save that just now. Your answers are still here, so you can try again."
    />
  ),
};

/** The first session: Help mode is on, and the first starter comes from what Alex said on step 2. */
export const FirstSessionWelcome = { render: () => <Session /> };

/** The person left step 2 empty: no name, and the starters are Dev Po's own. */
export const FirstSessionWithoutName = { render: () => <Session name="" interests="" /> };

/** Each Po opens with starters in its own line of work. */
export const FirstSessionSalesPo = { render: () => <Session assistant={salesPo} interests="" /> };

export const ChooseBotDark = { render: () => <Dark>{Playground.render()}</Dark> };
export const AboutYouFilledDark = { render: () => <Dark>{AboutYouFilled.render()}</Dark> };
export const FirstSessionWelcomeDark = { render: () => <Dark>{FirstSessionWelcome.render()}</Dark> };

function ModelTarget({ cloud, apiKey }: { cloud: boolean; apiKey?: boolean }) {
  return (
    <Frame>
      <OnboardingModelStep
        cloud={cloud}
        providers={[
          { id: 'anthropic', name: 'Anthropic', note: 'API key', signIn: false, apiKey: true },
          { id: 'openai-codex', name: 'OpenAI', note: 'Sign in with ChatGPT', signIn: true, apiKey: false },
        ]}
        selectedId={apiKey ? 'anthropic' : 'openai-codex'}
        useKey={false}
        keyValue=""
        phase={{ kind: 'choose' }}
        busy={false}
        onSelect={noop}
        onUseKeyChange={noop}
        onKeyChange={noop}
        onConnect={noop}
        onCancel={noop}
        onSkip={noop}
      />
    </Frame>
  );
}

export const CloudModelTarget = { render: () => <ModelTarget cloud /> };
export const DirectModelTarget = { render: () => <ModelTarget cloud={false} /> };
export const LoadingTarget = {
  render: () => (
    <Frame language={false}>
      <OnboardingLoadingStep />
    </Frame>
  ),
};

export const CloudKeyTarget = { render: () => <ModelTarget cloud apiKey /> };
export const CloudModelTargetDark = { render: () => <Dark>{CloudModelTarget.render()}</Dark> };
export const CloudKeyTargetDark = { render: () => <Dark>{CloudKeyTarget.render()}</Dark> };
export const DirectModelTargetDark = { render: () => <Dark>{DirectModelTarget.render()}</Dark> };
export const LoadingTargetDark = { render: () => <Dark>{LoadingTarget.render()}</Dark> };
