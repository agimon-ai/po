import { describe, expect, it } from 'vitest';

import {
  DEFAULT_REMOTE_SETTINGS,
  parseRemoteAccessSettings,
  REMOTE_SETTINGS_VERSION,
} from '../../../src/services/remoteAccessSettings';

describe('remote access settings', () => {
  it('parses a legacy settings object that still carries a sandbox key and drops the key', () => {
    const parsed = parseRemoteAccessSettings({
      version: REMOTE_SETTINGS_VERSION,
      ...DEFAULT_REMOTE_SETTINGS,
      idleMinutes: 45,
      sandbox: { enabled: true, workspaces: ['/work'] },
    });

    expect(parsed.warnings).toEqual([]);
    expect(parsed.settings).toEqual({ ...DEFAULT_REMOTE_SETTINGS, idleMinutes: 45 });
    expect(parsed.settings).not.toHaveProperty('sandbox');
  });

  it('seeds a profile from a v1 file that predates profiles', () => {
    const named = { kind: 'named', hostname: 'po.example.com', tokenFile: '/keys/token' } as const;
    const parsed = parseRemoteAccessSettings({ version: 1, ...DEFAULT_REMOTE_SETTINGS, tunnel: named });

    expect(parsed.warnings).toEqual([]);
    expect(parsed.settings.tunnel).toEqual(named);
    expect(parsed.settings.tunnelProfiles).toEqual({ named });
  });

  it('drops a malformed profile with one warning and keeps the selection', () => {
    const tailscale = { kind: 'tailscale', hostname: 'po.tail1234.ts.net' } as const;
    const parsed = parseRemoteAccessSettings({
      version: 1,
      ...DEFAULT_REMOTE_SETTINGS,
      tunnel: tailscale,
      tunnelProfiles: { named: { kind: 'tailscale', hostname: 'po.tail1234.ts.net' } },
    });

    expect(parsed.warnings).toHaveLength(1);
    expect(parsed.settings.tunnel).toEqual(tailscale);
    expect(parsed.settings.tunnelProfiles).toEqual({ tailscale });
  });

  it('parses a file without profiles as before', () => {
    const parsed = parseRemoteAccessSettings({ version: 1, ...DEFAULT_REMOTE_SETTINGS });

    expect(parsed.warnings).toEqual([]);
    expect(parsed.settings).toEqual(DEFAULT_REMOTE_SETTINGS);
  });
});
