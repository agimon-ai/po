import type { TunnelConfig } from '../../../../types/remoteAccess';
import { remoteView, seedRemoteStory } from '../../_components/Remote.fixture';
import { StoryFrame } from '../../_components/Story.fixture';
import { uiStateFor } from '../../_lib/uiState';
import { TunnelSettings } from './TunnelSettings';

const meta = { title: 'Web/TunnelSettings', component: TunnelSettings, tags: ['style-system'] };
export default meta;

export const Playground = {
  render: () => {
    seedRemoteStory();
    return (
      <StoryFrame>
        <TunnelSettings tunnel={{ kind: 'quick' }} />
      </StoryFrame>
    );
  },
};

export const Named = {
  render: () => {
    seedRemoteStory();
    return (
      <StoryFrame>
        <TunnelSettings
          tunnel={{
            kind: 'named',
            hostname: 'cockpit.example.invalid',
            name: 'development',
            tokenFile: '/workspace/tunnel-token',
          }}
        />
      </StoryFrame>
    );
  },
};

export const Tailscale = {
  render: () => {
    seedRemoteStory();
    return (
      <StoryFrame>
        <TunnelSettings tunnel={{ kind: 'tailscale', hostname: 'laptop.tailnet.ts.net' }} />
      </StoryFrame>
    );
  },
};

export const Tailcat = {
  render: () => {
    seedRemoteStory();
    return (
      <StoryFrame>
        <TunnelSettings tunnel={{ kind: 'tailcat' }} />
      </StoryFrame>
    );
  },
};

/** Local network HTTPS is fixed when Po starts, so the method is read-only here. */
export const LanLocked = {
  render: () => {
    seedRemoteStory();
    return (
      <StoryFrame>
        <TunnelSettings tunnel={{ kind: 'quick' }} locked />
      </StoryFrame>
    );
  },
};

const rememberedNamed: TunnelConfig = {
  kind: 'named',
  hostname: 'cockpit.example.invalid',
  tokenFile: '/workspace/tunnel-token',
};

/** Quick is saved, and choosing Named again brings back the hostname and token file saved for it. */
export const RemembersNamedAfterQuick = {
  render: () => {
    seedRemoteStory({
      view: { ...remoteView, settings: { ...remoteView.settings, tunnelProfiles: { named: rememberedNamed } } },
    });
    uiStateFor<TunnelConfig>('tunnel/draft', { kind: 'quick' }).setState(() => rememberedNamed);
    uiStateFor<TunnelConfig | undefined>('tunnel/base', undefined).setState(() => rememberedNamed);
    return (
      <StoryFrame>
        <TunnelSettings tunnel={{ kind: 'quick' }} />
      </StoryFrame>
    );
  },
};

/** Quick saved while Tailcat still runs: the note warns what the restart will do. */
export const RestartToApply = {
  render: () => {
    seedRemoteStory({
      view: {
        ...remoteView,
        status: 'on',
        publicUrl: 'https://story-tunnel.example.invalid',
        runningTunnel: { kind: 'tailcat' },
        restartRequired: true,
      },
    });
    return (
      <StoryFrame>
        <TunnelSettings tunnel={{ kind: 'quick' }} />
      </StoryFrame>
    );
  },
};
