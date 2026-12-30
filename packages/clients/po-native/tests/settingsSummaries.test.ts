import type { RemoteAccessStateView } from '@agimon-ai/po-remote/remoteContract';
import { describe, expect, it, vi } from 'vitest';

vi.mock('react-native', () => ({ Alert: {}, Linking: {}, Pressable: 'Pressable', Text: 'Text', View: 'View' }));
vi.mock('react-native-unistyles', () => ({ StyleSheet: { create: () => ({}) } }));
vi.mock('@agimon-ai/po-native-components', () => ({}));
vi.mock('../src/services/settingsApi', () => ({}));
vi.mock('../src/services/deviceTrust', () => ({}));
vi.mock('expo-camera', () => ({}));

const { connectedVia, lastSeen } = await import('../src/screens/RemoteControlScreen');
const { remoteSummary } = await import('../src/screens/SettingsScreen');
const { approvalTimeLeft } = await import('../src/components/ConnectCard');
const { PAIRING_REQUEST_TTL_MS } = await import('@agimon-ai/po-remote/remoteContract');

const NOW = Date.parse('2026-10-14T12:00:00Z');
const ago = (ms: number) => new Date(NOW - ms).toISOString();

describe('lastSeen', () => {
  it('reads recent times in plain words', () => {
    expect(lastSeen(ago(10_000), NOW)).toBe('just now');
    expect(lastSeen(ago(5 * 60_000), NOW)).toBe('5 min ago');
    expect(lastSeen(ago(3 * 3_600_000), NOW)).toBe('3 h ago');
    expect(lastSeen(ago(30 * 3_600_000), NOW)).toBe('yesterday');
  });

  it('passes an unreadable time through unchanged', () => {
    expect(lastSeen('soon', NOW)).toBe('soon');
  });
});

describe('connectedVia', () => {
  it('names how this phone reaches the computer from its own saved route', () => {
    expect(connectedVia({ relayRoute: '/api/private-relay/team/host' }, 'tunnel')).toBe('Po Cloud private relay');
    expect(connectedVia({ tailcat: true }, 'tunnel')).toBe('Tailcat');
    expect(connectedVia({ tlsCertificateSha256: 'A'.repeat(43) })).toBe('Local network HTTPS');
    expect(connectedVia({}, 'lan')).toBe('Local network HTTPS');
    expect(connectedVia({}, 'tunnel')).toBe('Direct tunnel');
  });
});

describe('approvalTimeLeft', () => {
  it('counts the contract wait down through expiry', () => {
    expect(approvalTimeLeft(PAIRING_REQUEST_TTL_MS)).toBe('About 3 min left to approve');
    expect(approvalTimeLeft(61_000)).toBe('About 2 min left to approve');
    expect(approvalTimeLeft(59_000)).toBe('Less than a minute left');
    expect(approvalTimeLeft(0)).toBe('Request expired. Scan again.');
  });
});

describe('remoteSummary', () => {
  const remote = (state: Partial<RemoteAccessStateView>) => state as RemoteAccessStateView;

  it('names the address without its scheme when on', () => {
    expect(remoteSummary(remote({ status: 'on', publicUrl: 'https://po-host.example.test' }))).toEqual({
      tone: 'green',
      text: 'On · po-host.example.test',
    });
  });

  it('carries the failure reason and reads off as muted', () => {
    expect(remoteSummary(remote({ status: 'failed', error: 'DNS' }))).toEqual({ tone: 'red', text: 'Failed · DNS' });
    expect(remoteSummary(remote({ status: 'off' }))).toEqual({ tone: 'muted', text: 'Off' });
  });
});
