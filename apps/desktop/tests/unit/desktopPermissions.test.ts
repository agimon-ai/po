import { describe, it, expect, vi } from 'vitest';

import { desktopPermissionStates, requestDesktopPermission } from '../../src/adapters/macos/permissions';
import { isDesktopPermission } from '../../src/types/permissions';
const mocks = vi.hoisted(() => ({ open: vi.fn(), probe: vi.fn(), capture: vi.fn() }));
vi.mock('node:fs/promises', () => ({ default: { access: vi.fn(), constants: { R_OK: 4 } } }));
vi.mock('electron', () => ({
  desktopCapturer: { getSources: mocks.capture },
  shell: { openExternal: mocks.open },
  systemPreferences: { isTrustedAccessibilityClient: () => false, getMediaAccessStatus: () => 'not-determined' },
}));
vi.mock('../../src/adapters/macos/computerUseBackend', () => ({ hasInputMonitoring: mocks.probe }));
describe('Input Monitoring', () => {
  it('reads without prompting and directs an explicit request only to its privacy pane', async () => {
    expect(isDesktopPermission('input-monitoring')).toBe(true);
    mocks.probe.mockResolvedValueOnce(false).mockResolvedValueOnce(true);
    expect((await desktopPermissionStates())['input-monitoring']).toBe('denied');
    expect(mocks.open).not.toHaveBeenCalled();
    expect((await requestDesktopPermission('input-monitoring'))['input-monitoring']).toBe('granted');
    expect(mocks.open).toHaveBeenCalledWith(
      'x-apple.systempreferences:com.apple.preference.security?Privacy_ListenEvent',
    );
    expect(mocks.capture).not.toHaveBeenCalled();
  });
});
