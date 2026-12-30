import { applyTheme, builtinTheme } from '@agimon-ai/po-theme';
import { type ReactNode, useEffect, useState } from 'react';

import type { TunnelConfig } from '../../../types/remoteAccess';
import { DEFAULT_RELAY_ADDRESS } from '../_lib/remoteAccessStore';
import { uiStateFor } from '../_lib/uiState';
import { remoteView, seedRemoteStory } from './Remote.fixture';
import { RemoteAccessDialog } from './RemoteAccessDialog';
import { RemoteAccessRelayTarget, type RelayTargetProps } from './RemoteAccessRelayTarget';
import { RemoteConnectionsDialog, AccessView } from './RemoteConnectionsDialog';
import { StoryFrame } from './Story.fixture';

export const meta = {
  title: 'Web/Remote/RemoteAccessDialog',
  component: RemoteAccessDialog,
  tags: ['style-system', 'mockup'],
};
export default meta;

export const Playground = {
  render: () => {
    seedRemoteStory();
    return (
      <StoryFrame>
        <RemoteAccessDialog />
      </StoryFrame>
    );
  },
};
export const Pairing = {
  render: () => {
    seedRemoteStory({ step: 'pairing', view: { ...remoteView, status: 'on' } });
    return (
      <StoryFrame>
        <RemoteAccessDialog />
      </StoryFrame>
    );
  },
};
export const Failure = {
  render: () => {
    seedRemoteStory({ error: 'The tunnel could not start. Check the host connection and try again.' });
    return (
      <StoryFrame>
        <RemoteAccessDialog />
      </StoryFrame>
    );
  },
};

const CLOUD = DEFAULT_RELAY_ADDRESS;
function RelayStory(props: RelayTargetProps) {
  const [address, setAddress] = useState(props.address);
  return (
    <StoryFrame>
      <RemoteAccessRelayTarget {...props} address={address} onAddressChange={setAddress} />
    </StoryFrame>
  );
}
const relay = (props: RelayTargetProps) => <RelayStory {...props} />;
/** Private relay states, approved against the frozen renders in .tmp/design/remote-control. */
export const RelayReady = { render: () => relay({ phase: 'ready', address: CLOUD }) };
export const RelayPending = { render: () => relay({ phase: 'pending', address: CLOUD }) };
export const RelayFailed = {
  render: () =>
    relay({
      phase: 'failed',
      address: 'https://cloud.example.invalid',
      error: 'Could not reach Po Cloud at this address. Check it and try again.',
    }),
};
export const RelayConnected = {
  render: () =>
    relay({ phase: 'connected', address: CLOUD, qr: 'https://example.invalid/relay#story-only', illustrative: true }),
};
export const AccountRelayLinked = {
  render: () => relay({ phase: 'ready', address: CLOUD, accountRelay: true, linked: true }),
};
export const AccountRelayConnected = {
  render: () => relay({ phase: 'connected', address: CLOUD, accountRelay: true }),
};

function ConcurrentConnections({
  relayOn,
  tunnelOn,
  accountRelay,
  relayClosedAt,
}: {
  relayOn: boolean;
  tunnelOn: boolean;
  accountRelay?: boolean;
  relayClosedAt?: string;
}) {
  const [address, setAddress] = useState(CLOUD);
  return (
    <StoryFrame>
      <RemoteConnectionsDialog
        relayStatus={relayOn ? 'on' : 'off'}
        tunnelStatus={tunnelOn ? 'on' : 'off'}
        accountRelay={accountRelay}
        relayClosedAt={relayClosedAt}
        address={address}
        onAddressChange={setAddress}
        onTunnelRestart={() => undefined}
      />
    </StoryFrame>
  );
}

function connectionsWith(view: Partial<typeof remoteView>, tunnelOn = false, relayOn = false) {
  return () => {
    seedRemoteStory({ view: { ...remoteView, ...view } });
    return <ConcurrentConnections relayOn={relayOn} tunnelOn={tunnelOn} />;
  };
}

/** Applies the shipped dark theme to the story root and restores the previous one on unmount. */
function DarkTheme({ children }: { children: ReactNode }) {
  useEffect(() => {
    const root = document.documentElement;
    const previousStyle = root.style.cssText;
    const previousName = root.getAttribute('data-theme');
    const theme = builtinTheme('po-nord-dark');
    if (theme === undefined) throw new Error('The po-nord-dark theme is not shipped.');
    applyTheme(theme, root);
    return () => {
      root.style.cssText = previousStyle;
      if (previousName === null) root.removeAttribute('data-theme');
      else root.setAttribute('data-theme', previousName);
    };
  }, []);
  return children;
}

export const ConnectionsOff = { render: connectionsWith({}) };
export const ConnectionsOn = {
  render: connectionsWith({ status: 'on', publicUrl: 'https://story-tunnel.example.invalid' }, true, true),
};
export const ConnectionsOnDark = {
  render: () => <DarkTheme>{ConnectionsOn.render()}</DarkTheme>,
};

export const ConnectionsTailscale = {
  render: connectionsWith({
    settings: { ...remoteView.settings, tunnel: { kind: 'tailscale', hostname: 'laptop.tailnet.ts.net' } },
  }),
};
export const ConnectionsTailcat = {
  render: connectionsWith({
    settings: { ...remoteView.settings, tunnel: { kind: 'tailcat' } },
    available: { cloudflared: true, tailcat: true },
  }),
};
/** The tunnel tool is missing: the card says so and offers Check again instead of a dead Turn on. */
export const CloudflaredMissing = {
  render: connectionsWith({ available: { cloudflared: false, tailcat: false } }),
};
/** The method's help opened, naming the running Tailcat rather than the saved Quick tunnel. */
export const ConnectionsHelpOpen = {
  render: () => {
    uiStateFor('connections/help', false).setState(() => true);
    return connectionsWith(
      {
        status: 'on',
        publicUrl: 'https://story-tunnel.example.invalid',
        available: both,
        runningTunnel: { kind: 'tailcat' },
        restartRequired: true,
      },
      true,
    )();
  },
};
export const LanActive = {
  render: connectionsWith({ transport: 'lan', status: 'on', publicUrl: 'https://192.0.2.10:7443' }, true),
};

/** Opens the Change method disclosure, optionally with an unsaved choice, as if the person had tapped it. */
function switcherWith(view: Partial<typeof remoteView>, draft?: TunnelConfig, tunnelOn = false, relayOn = false) {
  const render = connectionsWith(view, tunnelOn, relayOn);
  return () => {
    uiStateFor('switch/open', false).setState(() => true);
    uiStateFor<TunnelConfig | undefined>('switch/draft', undefined).setState(() => draft);
    return render();
  };
}
const both = { cloudflared: true, tailcat: true };
const namedRoute: TunnelConfig = { kind: 'named', hostname: 'po.example.com' };

export const MethodSwitcherOpen = { render: switcherWith({ available: both }) };
export const MethodSwitcherOpenDark = {
  render: () => <DarkTheme>{MethodSwitcherOpen.render()}</DarkTheme>,
};
export const MethodSubstepNamedInvalid = {
  render: switcherWith({ available: both }, { kind: 'named', hostname: 'not a hostname' }),
};
export const MethodSubstepTailscale = {
  render: switcherWith({ available: both }, { kind: 'tailscale', hostname: 'laptop.tailnet.ts.net' }),
};
export const TailcatUnavailable = {
  render: switcherWith({ available: { cloudflared: true, tailcat: false } }),
};
/** Quick to Tailcat while on with Po Cloud beside it: the route changes, so devices pair again. */
export const SwitchWhileOn = {
  render: switcherWith(
    { status: 'on', publicUrl: 'https://story-tunnel.example.invalid', available: both },
    { kind: 'tailcat' },
    true,
    true,
  ),
};
/** Quick saved while Tailcat still runs: no unsaved change, so the one action is Restart to apply. */
export const SwitchRestartRequired = {
  render: switcherWith(
    {
      status: 'on',
      publicUrl: 'https://story-tunnel.example.invalid',
      available: both,
      runningTunnel: { kind: 'tailcat' },
      restartRequired: true,
    },
    undefined,
    true,
  ),
};
/** Same named hostname, new token file: the route survives, so devices only reconnect. */
export const SwitchWhileOnSameRoute = {
  render: switcherWith(
    {
      status: 'on',
      publicUrl: 'https://po.example.com',
      available: both,
      settings: { ...remoteView.settings, tunnel: namedRoute },
    },
    { ...namedRoute, tokenFile: '~/.cloudflared/po.token' },
    true,
  ),
};

export const AccountRelayOff = {
  render: () => {
    seedRemoteStory();
    return <ConcurrentConnections relayOn={false} tunnelOn={false} accountRelay />;
  },
};
export const AccountRelayOn = {
  render: () => {
    seedRemoteStory();
    return <ConcurrentConnections relayOn tunnelOn={false} accountRelay />;
  },
};
/** Auto-close ended the relay. A quiet note, not a failure. Fixed local time so the render is deterministic. */
export const AccountRelayClosedAtLimit = {
  render: () => {
    seedRemoteStory();
    return <ConcurrentConnections relayOn={false} tunnelOn={false} accountRelay relayClosedAt="2026-11-22T02:52:00" />;
  },
};

function proposedAccess(state: 'active' | 'linked' | 'restore' | 'legacy') {
  const linked = state !== 'legacy';
  const active = state === 'active' || !linked;
  return {
    render: () => (
      <StoryFrame>
        <AccessView
          link={
            linked
              ? { origin: 'https://cloud.example.com', org: 'org_studio', host: 'relay-studio-01', subject: 'usr_42' }
              : undefined
          }
          restoreFailed={state === 'restore'}
          relayStatus={active ? 'on' : 'off'}
          tunnelStatus={linked ? 'on' : 'off'}
          tunnelLabel="Tailscale"
        />
      </StoryFrame>
    ),
  };
}
export const LinkedOnly = proposedAccess('linked');
export const RelayActive = proposedAccess('active');
export const RestoreFailed = proposedAccess('restore');
export const LegacyRelay = proposedAccess('legacy');
