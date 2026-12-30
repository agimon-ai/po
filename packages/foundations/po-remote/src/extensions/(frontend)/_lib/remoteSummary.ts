import { t as defaultT } from '@agimon-ai/po-core/web';

import { REMOTE_API_ROUTE, type RemoteAccessStateView, type TunnelConfig } from '../../../types/remoteAccess';

type Translate = typeof defaultT;
type TransportView = Pick<RemoteAccessStateView, 'transport' | 'settings' | 'runningTunnel'>;

/** The method a connection is using: the running one while it runs, else the saved one it will start with. */
export function activeTunnel(view: Pick<RemoteAccessStateView, 'settings' | 'runningTunnel'>): TunnelConfig {
  return view.runningTunnel ?? view.settings.tunnel;
}

/** The command the cockpit suggests when Tailscale Serve does not answer; the port is Po's default tunnel listener. */
export const TAILSCALE_SERVE_COMMAND = 'tailscale serve --bg --https=443 http://127.0.0.1:7543';

/**
 * The one place that names how this computer is reachable: the method, and who can reach it. Every dialog and the rail
 * read it, so no surface claims "public" or "cloudflared" for a private route. Never includes a Tailcat dial address.
 */
export function transportCopy(view: TransportView, t: Translate = defaultT): { name: string; scope: string } {
  if (view.transport === 'lan')
    return {
      name: t('remote.transport.lan', 'Local network (HTTPS)'),
      scope: t('remote.transport.lanScope', 'Private to this network'),
    };
  if (view.transport === 'relay')
    return {
      name: t('remote.transport.relay', 'Po Cloud'),
      scope: t('remote.transport.relayScope', 'Private relay'),
    };
  const tunnel = activeTunnel(view);
  switch (tunnel.kind) {
    case 'named':
      return { name: t('remote.transport.named', 'Named tunnel'), scope: tunnel.hostname };
    case 'tailscale':
      return {
        name: t('remote.transport.tailscale', 'Tailscale Serve'),
        scope: t('remote.transport.tailscaleScope', 'Private to your tailnet ({hostname})', {
          hostname: tunnel.hostname,
        }),
      };
    case 'tailcat':
      return {
        name: t('remote.transport.tailcat', 'Tailcat'),
        scope: t('remote.transport.tailcatScope', 'Private, Po app only'),
      };
    default:
      return {
        name: t('remote.transport.quick', 'Quick tunnel'),
        scope: t('remote.transport.quickScope', 'Public temporary address'),
      };
  }
}

/** "Tailscale Serve · Private to your tailnet (laptop.ts.net)" and the like. */
export function transportLabel(view: TransportView, t: Translate = defaultT): string {
  const copy = transportCopy(view, t);
  return `${copy.name} \u00b7 ${copy.scope}`;
}

/** Setup guidance for the configured method, with the one command the person may need to run. */
export function transportHelp(view: TransportView, t: Translate = defaultT): { text: string; command?: string } {
  if (view.transport === 'lan')
    return {
      text: t(
        'remote.help.lan',
        'Devices on the same network as this computer can connect. Nothing is exposed to the internet.',
      ),
    };
  if (view.transport === 'relay')
    return {
      text: t(
        'remote.help.relay',
        'Po Cloud forwards traffic to this computer. Sign in to Po on your phone with the same account.',
      ),
    };
  switch (activeTunnel(view).kind) {
    case 'named':
      return {
        text: t(
          'remote.help.named',
          'Use a hostname on a domain in your Cloudflare account, like po.example.com. Po creates the tunnel and its DNS record for you. The first time, sign cloudflared in to Cloudflare by running this in a terminal and choosing that domain:',
        ),
        command: 'cloudflared tunnel login',
      };
    case 'tailscale':
      return {
        text: t(
          'remote.help.tailscale',
          'Install Tailscale on this computer and your phone, and sign both in to the same tailnet. If the tunnel does not answer, run this on this computer:',
        ),
        command: TAILSCALE_SERVE_COMMAND,
      };
    case 'tailcat':
      return {
        text: t(
          'remote.help.tailcat',
          'Only the Po app can connect, with a key this computer allows. Nothing is exposed to the web.',
        ),
      };
    default:
      return {
        text: t(
          'remote.help.quick',
          'No Cloudflare account needed. Po gets a new temporary address each time the tunnel turns on, so pair your phone again after a restart. For an address that stays the same, choose Change method and pick Named tunnel.',
        ),
      };
  }
}
/** The binary the saved method needs, if any; Tailscale Serve and the private routes start nothing. */
export function requiredBinary(view: TransportView): 'cloudflared' | 'tailcat' | undefined {
  if (view.transport !== 'tunnel') return undefined;
  const kind = view.settings.tunnel.kind;
  return kind === 'tailcat' ? 'tailcat' : kind === 'tailscale' ? undefined : 'cloudflared';
}

/** True when the host checked and the configured method's binary is missing, so the cockpit can offer Check again. */
export function methodUnavailable(view: RemoteAccessStateView): boolean {
  const binary = requiredBinary(view);
  return binary !== undefined && view.available?.[binary] === false;
}

/** The one-line state a settings list shows beside Remote control, such as "On · Named tunnel · po.example.com". */
export function remoteSummaryText(remote: RemoteAccessStateView, t: Translate = defaultT): string {
  const method = transportCopy(remote, t).name;
  if (remote.status === 'on') {
    // A Tailcat address is a dial secret, so only the method is named.
    const host =
      activeTunnel(remote).kind === 'tailcat' && remote.transport === 'tunnel'
        ? undefined
        : remote.publicUrl?.replace(/^https?:\/\//u, '');
    return host
      ? t('remote.ui.summaryOnMethodHost', 'On \u00b7 {method} \u00b7 {host}', { method, host })
      : t('remote.ui.summaryOnMethod', 'On \u00b7 {method}', { method });
  }
  if (remote.status === 'starting') return t('remote.ui.summaryStarting', 'Starting');
  if (remote.status === 'failed') {
    const reason = tunnelFailureMessage(remote, t);
    return reason
      ? t('remote.ui.summaryError', 'Failed \u00b7 {error}', { error: reason })
      : t('remote.ui.summaryFailed', 'Failed');
  }
  return t('remote.ui.summaryOff', 'Off');
}

/** Reads the state through the host's transport; any failure shows no summary rather than a wrong one. */
export async function readRemoteSummary(
  request: (input: string, init?: RequestInit) => Promise<Response>,
): Promise<string | undefined> {
  const response = await request(REMOTE_API_ROUTE);
  if (!response.ok) return undefined;
  const body = (await response.json()) as { state?: RemoteAccessStateView };
  return body.state === undefined ? undefined : remoteSummaryText(body.state);
}

/**
 * What went wrong and what to do next, from the typed failure and the configured method rather than the host's
 * English text. Without a typed failure the host's message is shown as it came, through the relay wording map.
 */
export function tunnelFailureMessage(view: RemoteAccessStateView, t: Translate = defaultT): string | undefined {
  const kind = activeTunnel(view).kind;
  if (view.failure === undefined || view.transport !== 'tunnel')
    return view.error === undefined ? undefined : remoteFailureMessage(view.error, t);
  if (kind === 'tailscale')
    return t(
      'remote.error.tailscaleNoAnswer',
      'Tailscale Serve did not answer. Run the Serve command on this computer, then try again.',
    );
  const tailcat = kind === 'tailcat';
  switch (view.failure) {
    case 'not_installed':
      return tailcat
        ? t(
            'remote.error.tailcatNotInstalled',
            'Tailcat is not bundled in this install. Choose another connection method.',
          )
        : t(
            'remote.error.cloudflaredNotInstalled',
            'Install cloudflared (brew install cloudflared), then choose Check again.',
          );
    case 'spawn_failed':
      return tailcat
        ? t('remote.error.tailcatSpawnFailed', 'Tailcat could not be started. Try again.')
        : t('remote.error.cloudflaredSpawnFailed', 'cloudflared could not be started. Try again.');
    case 'timeout':
      return tailcat
        ? t('remote.error.tailcatTimeout', 'Tailcat did not report its address in time. Try again.')
        : t('remote.error.cloudflaredTimeout', 'cloudflared did not report a public address in time. Try again.');
    case 'self_test_failed':
      return t(
        'remote.error.selfTestFailedRetry',
        'The connection came up unguarded and was closed straight away. Try again.',
      );
    case 'exited':
      return tailcat
        ? t('remote.error.tailcatExited', 'Tailcat stopped on its own. Turn it on again.')
        : t('remote.error.cloudflaredExited', 'cloudflared stopped on its own. Turn it on again.');
  }
}

/** Localize the host's known relay messages; anything else is shown as it came. */
export function remoteFailureMessage(message: string, t: (key: string, fallback: string) => string): string {
  switch (message) {
    case 'Enter a Po Cloud HTTPS address.':
      return t('remote.error.relay.httpsAddress', 'Enter a Po Cloud HTTPS address.');
    case 'Enter the Po Cloud HTTPS origin without a path.':
      return t('remote.error.relay.originOnly', 'Enter the Po Cloud HTTPS origin without a path.');
    case 'Po Cloud returned an invalid link response.':
      return t('remote.error.relay.invalidResponse', 'Po Cloud returned an invalid link response.');
    case 'Po Cloud returned no link response.':
      return t('remote.error.relay.noResponse', 'Po Cloud returned no link response.');
    case 'Po Cloud link response was too large.':
      return t('remote.error.relay.responseTooLarge', 'Po Cloud link response was too large.');
    case 'Invalid saved Po Cloud relay link.':
      return t('remote.error.relay.invalidSavedLink', 'Invalid saved Po Cloud relay link.');
    case 'Po Cloud could not be reached. Check the address and try again.':
      return t('remote.error.relay.unreachable', 'Po Cloud could not be reached. Check the address and try again.');
    case 'Link this computer to Po Cloud before turning on the relay.':
      return t('remote.error.relay.linkFirst', 'Link this computer to Po Cloud before turning on the relay.');
    case 'Po Cloud link is already in progress.':
      return t('remote.error.relay.inProgress', 'Po Cloud link is already in progress.');
    case 'The computer signing key is not ready. Try again shortly.':
      return t('remote.error.relay.keyNotReady', 'The computer signing key is not ready. Try again shortly.');
    case 'This Po Cloud site could not start a relay link.':
      return t('remote.error.relay.startFailed', 'This Po Cloud site could not start a relay link.');
    case 'Po Cloud returned an invalid link request.':
      return t('remote.error.relay.invalidRequest', 'Po Cloud returned an invalid link request.');
    case 'Po Cloud returned an unexpected approval address.':
      return t('remote.error.relay.approvalAddress', 'Po Cloud returned an unexpected approval address.');
    case 'Start a new Po Cloud link. The previous link expired.':
      return t('remote.error.relay.expired', 'Start a new Po Cloud link. The previous link expired.');
    case 'Po Cloud did not approve the link. Start a new link.':
      return t('remote.error.relay.notApproved', 'Po Cloud did not approve the link. Start a new link.');
    case 'Po Cloud returned an invalid approved link.':
      return t('remote.error.relay.invalidApprovedLink', 'Po Cloud returned an invalid approved link.');
    case 'Private relay needs this computer to be enrolled in a team first.':
      return t('remote.error.relay.enrollFirst', 'Private relay needs this computer to be enrolled in a team first.');
    case 'The private relay did not admit this computer. Check that it is enrolled and the origin is right.':
      return t(
        'remote.error.relay.notAdmitted',
        'The private relay did not admit this computer. Check that it is enrolled and the origin is right.',
      );
    default:
      return message;
  }
}
