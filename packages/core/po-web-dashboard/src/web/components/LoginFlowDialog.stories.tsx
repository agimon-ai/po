import type { LoginFlowSnapshot } from '../../types/auth.ts';
import { dashboardStateFor } from '../stores/dashboardStateStore.ts';
import { LoginFlowDialog } from './LoginFlowDialog.tsx';
import { seedStorySession, StoryFrame, storyTheme } from './Story.fixture.tsx';

export const meta = {
  title: 'Web/LoginFlowDialog',
  component: LoginFlowDialog,
  tags: ['style-system'],
};
export default meta;

const flow: LoginFlowSnapshot = {
  id: 'story-login',
  providerId: 'example',
  providerName: 'Example provider',
  type: 'api_key',
  status: 'running',
  events: [],
};

export const Playground = {
  render: () => {
    seedStorySession();
    return (
      <StoryFrame>
        <LoginFlowDialog
          flow={{
            ...flow,
            prompt: { id: 'key', type: 'secret', message: 'Enter an API key', placeholder: 'Example key' },
          }}
          kind="model"
          targetLabel="Studio Mac"
          onAnswer={() => undefined}
          onCancel={() => undefined}
          onClose={() => undefined}
        />
      </StoryFrame>
    );
  },
};

export const DeviceCode = {
  render: () => {
    seedStorySession();
    return (
      <StoryFrame>
        <LoginFlowDialog
          flow={{
            ...flow,
            type: 'oauth',
            events: [{ type: 'device_code', userCode: 'ABCD-EFGH', verificationUri: 'https://example.invalid/device' }],
          }}
          kind="model"
          targetLabel="Studio Mac"
          onAnswer={() => undefined}
          onCancel={() => undefined}
          onClose={() => undefined}
        />
      </StoryFrame>
    );
  },
};

export const Failed = {
  render: () => {
    seedStorySession();
    return (
      <StoryFrame>
        <LoginFlowDialog
          flow={{ ...flow, status: 'failed', error: 'Authorization expired. Start again to request a new code.' }}
          kind="model"
          targetLabel="Studio Mac"
          onAnswer={() => undefined}
          onCancel={() => undefined}
          onClose={() => undefined}
        />
      </StoryFrame>
    );
  },
};

function LoginFlowDesignTarget({
  scheme = 'light',
  mode,
  initialCode = '',
  busy = false,
  statusError,
}: {
  scheme?: 'light' | 'dark';
  mode: 'remote' | 'local' | 'device-code';
  initialCode?: string;
  busy?: boolean;
  statusError?: string;
}) {
  seedStorySession();
  const storyFlowId = `story-po-${mode}-${busy ? 'busy' : 'idle'}-${initialCode ? 'pasted' : 'empty'}`;
  const promptId = 'callback';
  dashboardStateFor('providers/prompt', '').setState(() => JSON.stringify([storyFlowId, promptId]));
  dashboardStateFor('providers/answer', '').setState(() => initialCode);

  const authUrl = 'https://auth.openai.com/oauth/authorize?client_id=po-features';
  const deviceUri = 'https://auth.openai.com/device';

  const snapshot: LoginFlowSnapshot =
    mode === 'device-code'
      ? {
          id: storyFlowId,
          providerId: 'openai-codex',
          providerName: 'ChatGPT for Po features',
          type: 'oauth',
          status: 'running',
          events: [{ type: 'device_code', userCode: 'WXYZ-4829', verificationUri: deviceUri }],
        }
      : {
          id: storyFlowId,
          providerId: 'openai-codex',
          providerName: 'ChatGPT for Po features',
          type: 'oauth',
          status: 'running',
          remote: mode === 'remote',
          events: [{ type: 'auth_url', url: authUrl }],
          prompt: {
            id: promptId,
            type: 'text',
            message: 'Paste the redirect URL or code',
            placeholder: 'http://localhost:1455/auth/callback?code=...',
          },
        };

  return (
    <StoryFrame className="min-h-screen w-full bg-po-bg p-4">
      <div style={storyTheme(scheme)} className="min-h-screen bg-po-bg font-sans text-po-text">
        <LoginFlowDialog
          flow={snapshot}
          kind="po-feature"
          targetLabel="Studio Mac"
          busy={busy}
          statusError={statusError}
          onRetryStatus={() => undefined}
          onAnswer={() => undefined}
          onCancel={() => undefined}
          onClose={() => undefined}
        />
      </div>
    </StoryFrame>
  );
}

export const PoFeatureRemotePhone = {
  render: () => <LoginFlowDesignTarget mode="remote" />,
};

export const PoFeatureLocalFallback = {
  render: () => (
    <LoginFlowDesignTarget
      mode="local"
      statusError="Could not check sign-in status (network dropped). Your flow is still open."
    />
  ),
};

export const PoFeaturePasteReady = {
  render: () => (
    <LoginFlowDesignTarget mode="remote" initialCode="http://localhost:1455/auth/callback?code=ac_live_9821&state=ok" />
  ),
};

export const Submitting = {
  render: () => (
    <LoginFlowDesignTarget
      mode="remote"
      initialCode="http://localhost:1455/auth/callback?code=ac_live_9821&state=ok"
      busy
    />
  ),
};

export const DeviceCodePoFeature = {
  render: () => <LoginFlowDesignTarget mode="device-code" />,
};
