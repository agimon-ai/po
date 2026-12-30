import { t } from '@agimon-ai/po-core/web';

import type { TunnelAvailability, TunnelConfig, TunnelKind, TunnelProfiles } from '../../../types/remoteAccess';

type Translate = typeof t;

const PUBLIC_HOSTNAME =
  /^(?=.{1,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/iu;
// Mirrors the server check: exactly `device.tailnet.ts.net`.
const TAILNET_HOSTNAME = /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.ts\.net$/u;

/** The four methods the cockpit can choose, in the order every picker shows them. */
export function tunnelKinds(tr: Translate = t): { kind: TunnelKind; label: string; detail: string }[] {
  return [
    {
      kind: 'quick',
      label: tr('remote.ui.quickTunnel', 'Quick tunnel'),
      detail: tr(
        'remote.ui.noAccountNeededTheAddressChangesEachTime',
        'No account needed. The address changes each time.',
      ),
    },
    {
      kind: 'named',
      label: tr('remote.ui.namedTunnel', 'Named tunnel'),
      detail: tr('remote.ui.yourOwnDomainAndTheAddressStaysPut', 'Your own domain, and the address stays put.'),
    },
    {
      kind: 'tailscale',
      label: tr('remote.ui.tailscale', 'Tailscale'),
      detail: tr('remote.ui.privateToYourTailnetWithAStableAddress', 'Private to your tailnet, with a stable address.'),
    },
    {
      kind: 'tailcat',
      label: tr('remote.ui.tailcat', 'Tailcat'),
      detail: tr('remote.ui.privateToDevicesYouApproveWhenPairing', 'Private to devices you approve when pairing.'),
    },
  ];
}

export function namedTunnel(tunnel: TunnelConfig): Extract<TunnelConfig, { kind: 'named' }> {
  return tunnel.kind === 'named' ? tunnel : { kind: 'named', hostname: '' };
}

export function tailscaleTunnel(tunnel: TunnelConfig): Extract<TunnelConfig, { kind: 'tailscale' }> {
  return tunnel.kind === 'tailscale' ? tunnel : { kind: 'tailscale', hostname: '' };
}

type FieldKind = keyof TunnelProfiles;

/** A method's draft switched away from before saving, with the profile it started from. */
export type TunnelStash = Partial<Record<FieldKind, { draft: TunnelConfig; base: TunnelConfig | undefined }>>;

/** A method's fields when switching to it: the current draft if already on it, else what was remembered for it. */
export function draftFor(
  kind: string,
  current: TunnelConfig,
  remembered: Partial<Record<FieldKind, TunnelConfig>> = {},
): TunnelConfig {
  if (kind === current.kind) return current;
  if (kind === 'named') return namedTunnel(remembered.named ?? current);
  if (kind === 'tailscale') return tailscaleTunnel(remembered.tailscale ?? current);
  if (kind === 'tailcat') return { kind: 'tailcat' };
  return { kind: 'quick' };
}

/**
 * Stashes an outgoing draft against the profile it started from, never against live settings: an untouched draft is
 * dropped, so it cannot resend an old value over another editor's newer save.
 */
export function rememberDraft(stash: TunnelStash, current: TunnelConfig, base: TunnelConfig | undefined): TunnelStash {
  if (current.kind !== 'named' && current.kind !== 'tailscale') return stash;
  const { [current.kind]: _previous, ...rest } = stash;
  return JSON.stringify(current) === JSON.stringify(base)
    ? rest
    : { ...rest, [current.kind]: { draft: current, base } };
}

/** The stashed drafts complete enough to save, trimmed as saved. An incomplete one stays stashed. */
export function editedProfiles(stash: TunnelStash): TunnelProfiles {
  const profiles: TunnelProfiles = {};
  for (const entry of Object.values(stash)) {
    if (entry === undefined || invalidTunnelHostname(entry.draft)) continue;
    const tunnel = tunnelToSave(entry.draft);
    if (tunnel.kind === 'named') profiles.named = tunnel;
    if (tunnel.kind === 'tailscale') profiles.tailscale = tunnel;
  }
  return profiles;
}

/** What is left stashed after a save that sent `sent`. */
export function withoutSaved(stash: TunnelStash, sent: TunnelProfiles): TunnelStash {
  return Object.fromEntries(Object.entries(stash).filter(([kind]) => !(kind in sent))) as TunnelStash;
}

/**
 * Moves an editor to `kind`: the outgoing draft is stashed, and the incoming one comes from the stash, then from the
 * saved profile. Both editors use this so they remember the same way.
 */
export function switchDraft(
  kind: TunnelKind,
  from: { draft: TunnelConfig; base: TunnelConfig | undefined; stash: TunnelStash },
  profiles: TunnelProfiles | undefined,
): { draft: TunnelConfig; base: TunnelConfig | undefined; stash: TunnelStash } {
  if (kind === from.draft.kind) return from;
  const stashed = rememberDraft(from.stash, from.draft, from.base);
  if (kind !== 'named' && kind !== 'tailscale')
    return { draft: draftFor(kind, from.draft), base: undefined, stash: stashed };
  const { [kind]: entry, ...rest } = stashed;
  const remembered = entry?.draft ?? profiles?.[kind];
  return {
    draft: draftFor(kind, from.draft, { [kind]: remembered }),
    base: entry === undefined ? profiles?.[kind] : entry.base,
    stash: rest,
  };
}

/** Named and Tailscale need a hostname before they can save; the others save with one tap. */
export function needsFields(kind: TunnelKind): boolean {
  return kind === 'named' || kind === 'tailscale';
}

/** A saved file can lack the hostname its kind needs; treat that as empty rather than crash. */
function hostnameOf(tunnel: TunnelConfig): string {
  return 'hostname' in tunnel && typeof tunnel.hostname === 'string' ? tunnel.hostname.trim() : '';
}

export function invalidTunnelHostname(draft: TunnelConfig): boolean {
  const hostname = hostnameOf(draft);
  return (
    (draft.kind === 'named' && !PUBLIC_HOSTNAME.test(hostname)) ||
    (draft.kind === 'tailscale' && !TAILNET_HOSTNAME.test(hostname))
  );
}

function optional(value: string | undefined): string | undefined {
  const trimmed = value?.trim() ?? '';
  return trimmed === '' ? undefined : trimmed;
}

/** The setting as saved: trimmed, with empty optional fields dropped. */
export function tunnelToSave(draft: TunnelConfig): TunnelConfig {
  if (draft.kind === 'quick' || draft.kind === 'tailcat') return draft;
  const hostname = hostnameOf(draft);
  if (draft.kind === 'tailscale') return { kind: 'tailscale', hostname, ...(draft.publish ? { publish: true } : {}) };
  const tokenFile = optional(draft.tokenFile);
  const name = optional(draft.name);
  const configFile = optional(draft.configFile);
  return {
    kind: 'named',
    hostname,
    ...(tokenFile === undefined ? {} : { tokenFile }),
    ...(name === undefined ? {} : { name }),
    ...(configFile === undefined ? {} : { configFile }),
  };
}

/** Why a method cannot start on this computer, when the host checked and its tool is missing. */
export function unavailableReason(
  kind: TunnelKind,
  available: TunnelAvailability | undefined,
  tr: Translate = t,
): string | undefined {
  if (kind === 'tailcat' && available?.tailcat === false)
    return tr('remote.ui.tailcatIsNotBundledInThisInstall', 'Tailcat is not bundled in this install.');
  if ((kind === 'quick' || kind === 'named') && available?.cloudflared === false)
    return tr('remote.ui.needsCloudflaredOnThisComputer', 'Needs cloudflared on this computer.');
  return undefined;
}

/**
 * Phones keep the address they paired on, so a restart only keeps them connected when the address survives: the same
 * Named or Tailscale hostname, or Tailcat with its saved key. A Quick tunnel mints a new address every start.
 */
export function routeSurvives(current: TunnelConfig, next: TunnelConfig): boolean {
  if (current.kind !== next.kind) return false;
  if (current.kind === 'tailcat') return true;
  if (current.kind === 'quick') return false;
  return hostnameOf(current) === hostnameOf(next);
}

/** The truthful warning shown before Save and restart to apply. */
export function switchWarning(current: TunnelConfig, next: TunnelConfig, cloudOn: boolean, tr: Translate = t): string {
  if (routeSurvives(current, next))
    return tr(
      'remote.ui.connectedDevicesWillDisconnectBrieflyAndReconnect',
      'Connected devices will disconnect briefly and reconnect.',
    );
  const method = tunnelKinds(tr).find((option) => option.kind === current.kind)?.label ?? current.kind;
  const repair = tr(
    'remote.ui.devicesPairedThroughMethodWillNeedToPairAgain',
    'Devices paired through {method} will need to pair again.',
    {
      method,
    },
  );
  return cloudOn
    ? `${repair} ${tr('remote.ui.poCloudDevicesStayConnected', 'Po Cloud devices stay connected.')}`
    : repair;
}
