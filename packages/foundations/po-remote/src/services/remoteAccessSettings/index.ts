/**
 * The persisted remote-access settings, and how a bad file becomes a good one.
 *
 * Every failure here is recoverable by falling back, never by throwing: a
 * corrupt settings file must not stop the cockpit from starting, because the
 * cockpit is how you would fix it.
 */

import type { RemoteAccessSettings, TunnelConfig, TunnelProfiles } from '../../types/remoteContract';

/** Bumped when a field changes meaning; an unrecognised version falls back to defaults. */
export const REMOTE_SETTINGS_VERSION = 1;

const MIN_MINUTES = 1;
const MAX_MINUTES = 1440;
const MIN_HOURS = 1;
const MAX_HOURS = 720;

/**
 * Both time limits start off.
 *
 * The durations are still here so switching one on lands on a sensible number
 * rather than an empty field. What being off actually means: a tunnel stays up
 * until it is closed or the hub restarts, and a paired session lasts until it
 * is revoked or remote access is switched off. Those two events are the only
 * expiry there is by default.
 */
export const DEFAULT_REMOTE_SETTINGS: RemoteAccessSettings = {
  autoCloseEnabled: false,
  autoCloseMinutes: 60,
  sessionExpiryEnabled: false,
  idleMinutes: 30,
  absoluteHours: 12,
  tunnel: { kind: 'quick' },
};

export interface ParsedRemoteSettings {
  settings: RemoteAccessSettings;
  /** Everything that had to be corrected, so the host can say so once rather than silently differ. */
  warnings: string[];
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function readBoolean(raw: unknown, fallback: boolean, field: string, warnings: string[]): boolean {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'boolean') {
    warnings.push(`${field} must be true or false; using ${String(fallback)}.`);
    return fallback;
  }
  return raw;
}

function readClamped(
  raw: unknown,
  fallback: number,
  bounds: { min: number; max: number },
  field: string,
  warnings: string[],
): number {
  if (raw === undefined) return fallback;
  if (typeof raw !== 'number' || !Number.isFinite(raw)) {
    warnings.push(`${field} must be a number; using ${String(fallback)}.`);
    return fallback;
  }
  const clamped = Math.min(bounds.max, Math.max(bounds.min, Math.round(raw)));
  if (clamped !== raw) {
    warnings.push(
      `${field} must be between ${String(bounds.min)} and ${String(bounds.max)}; using ${String(clamped)}.`,
    );
  }
  return clamped;
}

const TAILNET_LABEL = '[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?';
const TAILSCALE_SERVE_HOSTNAME = new RegExp(`^${TAILNET_LABEL}\\.${TAILNET_LABEL}\\.ts\\.net$`, 'u');

/** The exact MagicDNS name Tailscale Serve answers on: `device.tailnet.ts.net`, no scheme, port or path. */
export function isTailscaleServeHostname(value: unknown): value is string {
  return typeof value === 'string' && TAILSCALE_SERVE_HOSTNAME.test(value);
}

/**
 * A tunnel configuration is only accepted whole.
 *
 * A named tunnel missing its hostname is not a named tunnel with a default, it
 * is a misconfiguration, and quietly falling back to a quick tunnel would swap
 * a stable origin for a rotating one without telling anybody.
 */
function readTunnel(raw: unknown, warnings: string[]): TunnelConfig {
  if (raw === undefined) return DEFAULT_REMOTE_SETTINGS.tunnel;
  if (!isRecord(raw)) {
    warnings.push('tunnel must be an object; using a quick tunnel.');
    return { kind: 'quick' };
  }
  if (raw.kind === 'quick') return { kind: 'quick' };
  if (raw.kind === 'tailcat') return { kind: 'tailcat' };
  if (raw.kind === 'tailscale') {
    if (isTailscaleServeHostname(raw.hostname))
      return { kind: 'tailscale', hostname: raw.hostname, ...(raw.publish === true ? { publish: true } : {}) };
    warnings.push('Tailscale needs the device DNS name (device.tailnet.ts.net); using a quick tunnel.');
    return { kind: 'quick' };
  }
  if (raw.kind !== 'named') {
    warnings.push(`tunnel.kind must be "quick", "named", "tailscale" or "tailcat"; using a quick tunnel.`);
    return { kind: 'quick' };
  }
  if (typeof raw.hostname !== 'string' || raw.hostname === '') {
    warnings.push('A named tunnel needs a hostname; using a quick tunnel.');
    return { kind: 'quick' };
  }
  return {
    kind: 'named',
    hostname: raw.hostname,
    ...(typeof raw.name === 'string' && raw.name !== '' ? { name: raw.name } : {}),
    ...(typeof raw.tokenFile === 'string' && raw.tokenFile !== '' ? { tokenFile: raw.tokenFile } : {}),
    ...(typeof raw.configFile === 'string' && raw.configFile !== '' ? { configFile: raw.configFile } : {}),
  };
}

/**
 * Each remembered method, read whole like the selected one. The selected Named or Tailscale tunnel is always its
 * own profile, so a file saved before profiles existed still remembers it.
 */
function readProfiles(raw: unknown, tunnel: TunnelConfig, warnings: string[]): TunnelProfiles | undefined {
  const profiles: TunnelProfiles = {};
  if (isRecord(raw)) {
    for (const kind of ['named', 'tailscale'] as const) {
      if (raw[kind] === undefined) continue;
      const read = readTunnel(raw[kind], []);
      if (read.kind === 'named' && kind === 'named') profiles.named = read;
      else if (read.kind === 'tailscale' && kind === 'tailscale') profiles.tailscale = read;
      else warnings.push(`tunnelProfiles.${kind} is not a valid ${kind} tunnel; dropping it.`);
    }
  } else if (raw !== undefined) warnings.push('tunnelProfiles must be an object; dropping it.');
  if (tunnel.kind === 'named') profiles.named = tunnel;
  if (tunnel.kind === 'tailscale') profiles.tailscale = tunnel;
  return profiles.named === undefined && profiles.tailscale === undefined ? undefined : profiles;
}

export function parseRemoteAccessSettings(raw: unknown): ParsedRemoteSettings {
  const warnings: string[] = [];
  if (!isRecord(raw)) {
    return { settings: DEFAULT_REMOTE_SETTINGS, warnings };
  }
  if (raw.version !== REMOTE_SETTINGS_VERSION) {
    warnings.push(
      `Settings version ${String(raw.version)} is not version ${String(REMOTE_SETTINGS_VERSION)}; using defaults.`,
    );
    return { settings: DEFAULT_REMOTE_SETTINGS, warnings };
  }
  const defaults = DEFAULT_REMOTE_SETTINGS;
  const tunnel = readTunnel(raw.tunnel, warnings);
  const tunnelProfiles = readProfiles(raw.tunnelProfiles, tunnel, warnings);
  return {
    settings: {
      autoCloseEnabled: readBoolean(raw.autoCloseEnabled, defaults.autoCloseEnabled, 'autoCloseEnabled', warnings),
      autoCloseMinutes: readClamped(
        raw.autoCloseMinutes,
        defaults.autoCloseMinutes,
        { min: MIN_MINUTES, max: MAX_MINUTES },
        'autoCloseMinutes',
        warnings,
      ),
      sessionExpiryEnabled: readBoolean(
        raw.sessionExpiryEnabled,
        defaults.sessionExpiryEnabled,
        'sessionExpiryEnabled',
        warnings,
      ),
      idleMinutes: readClamped(
        raw.idleMinutes,
        defaults.idleMinutes,
        { min: MIN_MINUTES, max: MAX_MINUTES },
        'idleMinutes',
        warnings,
      ),
      absoluteHours: readClamped(
        raw.absoluteHours,
        defaults.absoluteHours,
        { min: MIN_HOURS, max: MAX_HOURS },
        'absoluteHours',
        warnings,
      ),
      tunnel,
      ...(tunnelProfiles === undefined ? {} : { tunnelProfiles }),
    },
    warnings,
  };
}

export function serializeRemoteAccessSettings(settings: RemoteAccessSettings): unknown {
  return { version: REMOTE_SETTINGS_VERSION, ...settings };
}
