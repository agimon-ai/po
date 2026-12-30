import { Button, GlobeIcon, Panel, SectionLabel, SparklesIcon } from '@agimon-ai/po-web-components';
import { type ReactNode, useState } from 'react';

import { GentleAsk } from './GentleAsk.tsx';
import { StoryFrame, storyTheme } from './Story.fixture.tsx';

const noop = (): void => undefined;
const CONNECT_PROVIDER = 'Connect a provider';
const SIGN_IN_WITH_PO = 'Sign in with Po';

const meta = { title: 'Web/Components/GentleAsk', component: GentleAsk, tags: ['style-system', 'mockup'] };
export default meta;

/** Home, signed out, when this Po can reach a sign-in server. */
export const Playground = {
  render: () => (
    <StoryFrame>
      <GentleAsk
        testId="home-sign-in-ask"
        icon={<GlobeIcon aria-hidden className="size-5 shrink-0" />}
        title="Your Po Cloud sessions can live here too"
        description="Sign in whenever you are ready. Sessions on this computer stay here."
        action={SIGN_IN_WITH_PO}
        onAction={noop}
      />
    </StoryFrame>
  ),
};

/** Home, after onboarding skipped the provider: nothing can run until one is connected. */
export const ProviderMissing = {
  render: () => (
    <StoryFrame>
      <GentleAsk
        testId="home-provider-ask"
        icon={<SparklesIcon aria-hidden className="size-5 shrink-0" />}
        title="Mira needs an AI provider to start work"
        description="Connect one whenever you are ready. You can keep looking around until then."
        action={CONNECT_PROVIDER}
        onAction={noop}
      />
    </StoryFrame>
  ),
};

export const PlaygroundDark = { render: () => <div style={storyTheme('dark')}>{Playground.render()}</div> };
export const ProviderMissingDark = { render: () => <div style={storyTheme('dark')}>{ProviderMissing.render()}</div> };

// New targets are additive. Earlier story identities and fixtures remain unchanged.
const providerTarget = {
  icon: <SparklesIcon aria-hidden className="size-5" />,
  title: 'Put Po to work',
  description: 'Connect an AI provider so your agent can get started.',
  action: CONNECT_PROVIDER,
};
const accountTarget = {
  icon: <GlobeIcon aria-hidden className="size-5" />,
  title: 'Your cloud sessions, right here',
  description: 'Sign in with Po to bring them into view.',
  action: SIGN_IN_WITH_PO,
};

function ReminderTarget({
  icon,
  title,
  description,
  action,
  secondary = false,
  onAction = noop,
}: {
  icon: ReactNode;
  title: string;
  description: string;
  action: string;
  secondary?: boolean;
  onAction?: () => void;
}) {
  return (
    <Panel asChild className="rounded-lg border-po-border-soft p-5 sm:p-6">
      <section aria-label={title}>
        <div className="flex items-start gap-4">
          <div className="flex size-10 shrink-0 items-center justify-center rounded-lg bg-po-tint-magenta text-po-magenta">
            {icon}
          </div>
          <div className="flex min-w-0 flex-1 flex-col gap-2">
            <h2 className="text-base font-semibold text-po-hi">{title}</h2>
            <p className="text-base leading-relaxed text-po-dim">{description}</p>
          </div>
        </div>
        <Button
          variant={secondary ? 'outline' : 'success'}
          size="md"
          className="mt-4 min-h-11 w-full whitespace-normal sm:ml-14 sm:w-auto"
          onClick={onAction}
        >
          {action}
        </Button>
      </section>
    </Panel>
  );
}

function ReminderPreview({ dark = false, desktop = false }: { dark?: boolean; desktop?: boolean }) {
  return (
    <div style={storyTheme(dark ? 'dark' : 'light')}>
      <StoryFrame className="min-h-screen w-screen bg-po-bg p-4 sm:p-8">
        <div className="mx-auto flex max-w-3xl flex-col gap-4">
          <SectionLabel>{desktop ? 'Desktop reminders' : 'Cloud reminders: alternative states'}</SectionLabel>
          <ReminderTarget {...providerTarget} />
          <ReminderTarget
            {...accountTarget}
            secondary={desktop}
            title={desktop ? 'Your cloud sessions can join you here' : accountTarget.title}
            description={
              desktop ? 'Sign in when you are ready. Sessions on this computer stay here.' : accountTarget.description
            }
          />
        </div>
      </StoryFrame>
    </div>
  );
}

export const Cloud = { render: () => <ReminderPreview /> };
export const CloudDark = { render: () => <ReminderPreview dark /> };
export const Desktop = { render: () => <ReminderPreview desktop /> };
export const DesktopDark = { render: () => <ReminderPreview desktop dark /> };
export const LongContent = {
  render: () => (
    <div style={storyTheme('light')}>
      <StoryFrame className="min-h-screen w-screen bg-po-bg p-4">
        <ReminderTarget
          {...providerTarget}
          title="Give the agent helping with your shared research workspace a model to work with"
          description="Connect an AI provider whenever you are ready. You can keep exploring this workspace and its settings before starting any work."
        />
      </StoryFrame>
    </div>
  ),
};

function InteractiveReminder() {
  const [presses, setPresses] = useState(0);
  return (
    <div className="mx-auto flex max-w-3xl flex-col gap-4">
      <ReminderTarget {...providerTarget} onAction={() => setPresses((value) => value + 1)} />
      <output aria-live="polite" className="text-base text-po-dim">
        Preview action count: {presses}. No provider connection is made.
      </output>
    </div>
  );
}

export const Interactive = {
  render: () => (
    <div style={storyTheme('light')}>
      <StoryFrame className="min-h-screen w-screen bg-po-bg p-4">
        <InteractiveReminder />
      </StoryFrame>
    </div>
  ),
};
