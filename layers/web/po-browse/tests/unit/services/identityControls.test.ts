import type { BrowseRuntime } from '@agimon-ai/po-browse-tool';
import { describe, expect, it, vi } from 'vitest';

import type { BrowseHost } from '../../../src/services/browseRuntime/type';
import { createIdentityControls, SHARED_BROWSER_MESSAGE } from '../../../src/services/identityControls';
import type { ProfileBrowser } from '../../../src/services/profileBrowserAdapter/type';

function setup(pages: { id: string; ownerId?: string; url: string }[], live = true) {
  const call = vi.fn(async (_owner: string, tool: string, _input: unknown) => ({
    text: tool === 'browser_launch' ? JSON.stringify({ browserId: 'b2' }) : '{}',
  }));
  const runtime = {
    browserService: { getBrowserByProfile: (name: string) => (live && name === 'work' ? { id: 'b1' } : undefined) },
    pageRegistry: { findByBrowser: () => pages.map((page) => ({ ...page, browserId: 'b1' })) },
  } as unknown as BrowseRuntime;
  const host = { runtime, call } as unknown as BrowseHost;
  const profile = {
    launchInput: async (input: Record<string, unknown>) => input,
    policy: () => undefined,
    opened: vi.fn(),
  } as unknown as ProfileBrowser;
  return { call, controls: createIdentityControls(host, profile, 'po-s1') };
}

const signal = new AbortController().signal;

describe('identityControls', () => {
  it('does not let sleep or relaunch target a managed browser by name', async () => {
    const { controls, call } = setup([]);
    await expect(controls.sleep('po-shared-search', signal)).rejects.toThrow('Managed');
    await expect(controls.relaunch('PO-SHARED-search', false, [], signal)).rejects.toThrow('Managed');
    expect(call).not.toHaveBeenCalled();
  });
  it('saves the profile before closing its browser', async () => {
    const { call, controls } = setup([{ id: 'p1', ownerId: 'po-s1', url: 'https://a.test/' }]);
    await controls.sleep('work', signal);
    expect(call.mock.calls.map(([, tool, input]) => [tool, input])).toEqual([
      ['browser_save_profile_state', { profileName: 'work', browserId: 'b1' }],
      ['browser_close', { browserId: 'b1' }],
    ]);
  });

  it('sleep releases only this owner when another session has tabs', async () => {
    const { controls, call } = setup([
      { id: 'a', ownerId: 'po-s1', url: 'https://a.test/' },
      { id: 'b', ownerId: 'po-other', url: 'https://b.test/' },
    ]);
    await controls.sleep('work', signal);
    expect(call.mock.calls).toEqual([['po-s1', 'browser_close', { browserId: 'b1' }, expect.any(AbortSignal)]]);
  });
  it('never closes a browser that holds another session’s tabs', async () => {
    const { call, controls } = setup([
      { id: 'p1', ownerId: 'po-s1', url: 'https://a.test/' },
      { id: 'p2', ownerId: 'po-other', url: 'https://b.test/' },
    ]);
    await expect(controls.relaunch('work', false, [], signal)).rejects.toThrow(SHARED_BROWSER_MESSAGE);
    expect(call).not.toHaveBeenCalled();
  });

  it('switches the window by reopening the tabs the live browser held', async () => {
    const { call, controls } = setup([
      { id: 'p1', ownerId: 'po-s1', url: 'https://a.test/' },
      { id: 'p2', ownerId: 'po-s1', url: 'https://b.test/x' },
    ]);
    await controls.relaunch('work', true, ['https://ignored.test/'], signal);
    expect(call.mock.calls.slice(2).map(([, tool, input]) => [tool, input])).toEqual([
      ['browser_launch', { profileName: 'work', headless: true, url: 'https://a.test/' }],
      ['browser_new_page', { browserId: 'b2', url: 'https://b.test/x', setAsCurrent: false }],
    ]);
  });

  it('wakes an asleep profile with the tabs the dock remembers', async () => {
    const { call, controls } = setup([], false);
    await controls.relaunch('work', false, ['https://a.test/'], signal);
    expect(call.mock.calls.map(([, tool, input]) => [tool, input])).toEqual([
      ['browser_launch', { profileName: 'work', headless: false, url: 'https://a.test/' }],
    ]);
  });
});
