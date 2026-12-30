import { type ReactNode, useState } from 'react';

import { storyTheme } from '../../components/Story.fixture.tsx';
import { LanguagePicker } from './LanguagePicker';
import { OnboardingModelStep, type OnboardingModelPhase, type OnboardingProvider } from './OnboardingSteps.tsx';

// The five featured providers, as the approved First run design shows them.
const providers: readonly OnboardingProvider[] = [
  { id: 'anthropic', name: 'Anthropic', note: 'Claude Pro, Max, Team or Enterprise', signIn: true, apiKey: true },
  { id: 'openai-codex', name: 'OpenAI', note: 'ChatGPT Plus, Pro or Team', signIn: true, apiKey: true },
  { id: 'github-copilot', name: 'GitHub Copilot', note: 'Your Copilot plan', signIn: true, apiKey: false },
  { id: 'google', name: 'Google', note: 'A Gemini API key', signIn: false, apiKey: true },
  { id: 'openrouter', name: 'OpenRouter', note: 'Many models with one key', signIn: false, apiKey: true },
];

const noop = (): void => undefined;

/** A language pack a computer contributes, so the picker shows more than English. */
const LOCALES = [
  { name: 'vi', nativeLabel: 'Tiếng Việt' },
  { name: 'zh-CN', nativeLabel: '简体中文' },
];

function Frame({ children, languageOpen }: { children: ReactNode; languageOpen?: boolean | undefined }) {
  return (
    <div className="flex h-screen w-screen flex-col bg-po-bg font-sans text-po-text">
      <LanguagePicker locales={LOCALES} defaultOpen={languageOpen} />
      {children}
    </div>
  );
}

/** The shipped dark theme around any story below. */
function Dark({ children }: { children: ReactNode }) {
  return <div style={storyTheme('dark')}>{children}</div>;
}

function Model({
  initialId = 'anthropic',
  phase = { kind: 'choose' },
  busy = false,
  languageOpen,
}: {
  initialId?: string;
  phase?: OnboardingModelPhase;
  busy?: boolean;
  languageOpen?: boolean;
}) {
  const [selectedId, setSelectedId] = useState<string | null>(initialId);
  const [useKey, setUseKey] = useState(false);
  const [keyValue, setKeyValue] = useState('');
  return (
    <Frame languageOpen={languageOpen}>
      <OnboardingModelStep
        providers={providers}
        selectedId={selectedId}
        useKey={useKey}
        keyValue={keyValue}
        phase={phase}
        busy={busy}
        onSelect={setSelectedId}
        onUseKeyChange={setUseKey}
        onKeyChange={setKeyValue}
        onConnect={noop}
        onCancel={noop}
        onShowAll={noop}
        onSkip={noop}
      />
    </Frame>
  );
}

/** The runtime model step, under the export names of the approved First run design. */
const meta = {
  title: 'Web/Onboarding/Steps',
  component: OnboardingModelStep,
  tags: ['style-system', 'mockup'],
};
export default meta;

export const Playground = { render: () => <Model /> };

export const ConnectModelWithKey = { render: () => <Model initialId="google" /> };

export const ConnectModelWaiting = {
  render: () => <Model phase={{ kind: 'waiting', signInUrl: 'https://claude.ai/oauth/authorize' }} />,
};

export const ConnectModelUnfinished = { render: () => <Model phase={{ kind: 'unfinished' }} /> };

export const ConnectModelFailed = { render: () => <Model phase={{ kind: 'failed' }} /> };

export const ConnectModelConnected = { render: () => <Model phase={{ kind: 'connected' }} /> };

export const PlaygroundDark = { render: () => <Dark>{Playground.render()}</Dark> };

/** The language menu open: English and each pack a computer contributes, named in its own language. */
export const LanguageMenuOpen = { render: () => <Model languageOpen /> };
