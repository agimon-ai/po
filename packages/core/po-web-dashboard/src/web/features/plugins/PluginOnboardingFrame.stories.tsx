import { Button } from '@agimon-ai/po-web-components';
import type { ReactNode } from 'react';

import { StoryFrame } from '../../components/Story.fixture.tsx';
import { type OnboardingFrameState, PluginOnboardingFrame } from './PluginOnboardingFrame';
import { HOST_DESTINATION, IMAGE_MAKER, useDocumentTheme } from './plugins.fixture';

/**
 * Target for the host's setup frame around a plugin's own onboarding. Everything inside the body is
 * Image maker's contribution (drawn inline here); the header, status pill, destination line, close
 * and the loading, failed and finished states belong to the host.
 */
const meta = { title: 'Web/Plugins/Onboarding frame', tags: ['style-system'] };
export default meta;

/** Image maker's body while it needs the "ChatGPT for Po features" sign-in. */
function SignInBody({ model }: { model: 'none' | 'chatgpt' }) {
  return (
    <div className="flex flex-col gap-4">
      <p className="text-base leading-relaxed text-po-text">
        Image maker uses your ChatGPT account to make pictures. Each picture counts toward your ChatGPT plan.
      </p>
      <p className="text-sm leading-relaxed text-po-dim">
        {model === 'none'
          ? "You don't need a chat model for this. Image maker works on its own, and you can connect one in Settings later."
          : 'You already chat through ChatGPT. Po features use their own sign-in, so it asks once more here.'}
      </p>
      <div className="flex flex-wrap items-center gap-x-6 gap-y-3 rounded-lg border border-po-border bg-po-bg px-4 py-3">
        <div className="flex min-w-0 flex-1 flex-col gap-0.5">
          <span className="text-base font-medium text-po-hi">ChatGPT sign-in for Po features</span>
          <span className="text-sm text-po-dim">
            Opens ChatGPT in a new tab. Nothing is shared until you agree there.
          </span>
        </div>
        <Button variant="primary">Sign in with ChatGPT</Button>
      </div>
    </div>
  );
}

/** Image maker's finished body: one prompt to try. */
function TryBody() {
  return (
    <div className="flex flex-wrap items-center gap-x-6 gap-y-3 rounded-lg border border-po-border bg-po-bg px-4 py-3">
      <div className="flex min-w-0 flex-1 flex-col gap-0.5">
        <span className="text-sm text-po-dim">Try it</span>
        <span className="text-base text-po-hi">"Draw a calm bamboo forest at dawn"</span>
      </div>
      <Button>Start a session with this</Button>
    </div>
  );
}

function Target({
  state,
  dark = false,
  activation = 'before-setup',
  body,
  detail,
}: {
  state: OnboardingFrameState;
  dark?: boolean;
  activation?: 'before-setup' | 'after-setup';
  body?: ReactNode;
  detail?: string;
}) {
  useDocumentTheme(dark ? 'dark' : 'light');
  return (
    <StoryFrame className="min-h-screen bg-po-bg">
      <PluginOnboardingFrame
        open
        plugin={IMAGE_MAKER}
        state={state}
        activation={activation}
        destination={
          activation === 'after-setup' ? `${HOST_DESTINATION} once setup is done` : 'Joined Everyday (host default)'
        }
        detail={detail}
        onChangeDestination={() => undefined}
        onRetry={() => undefined}
        onClose={() => undefined}
      >
        {body}
      </PluginOnboardingFrame>
    </StoryFrame>
  );
}

export const Playground = { render: () => <Target state="needs-setup" body={<SignInBody model="none" />} /> };
export const NeedsSetupDark = {
  render: () => <Target state="needs-setup" dark body={<SignInBody model="none" />} />,
};
export const ChatModelAlreadyConnected = {
  render: () => <Target state="needs-setup" body={<SignInBody model="chatgpt" />} />,
};
export const MustFinishFirst = {
  render: () => <Target state="needs-setup" activation="after-setup" body={<SignInBody model="none" />} />,
};
export const Loading = { render: () => <Target state="loading" /> };
export const Checking = { render: () => <Target state="checking" /> };
export const Ready = { render: () => <Target state="ready" body={<TryBody />} /> };
export const CheckFailed = {
  render: () => <Target state="failed" detail="Studio Mac didn't answer in time." />,
};
export const SetupCrashed = { render: () => <Target state="crashed" /> };
export const Unavailable = { render: () => <Target state="unavailable" /> };
