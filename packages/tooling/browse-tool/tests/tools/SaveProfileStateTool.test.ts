import path from 'node:path';

import { beforeEach, describe, expect, it, vi } from 'vitest';

import { nodeToolFs } from '../../src/container/index.js';
import type { IBrowserService } from '../../src/services/BrowserService.js';
import type { IExtensionPageProxy } from '../../src/services/ExtensionPageProxy.js';
import type { ExtensionTaskQueue } from '../../src/services/ExtensionTaskQueue.js';
import type { IProfileService } from '../../src/services/ProfileService.js';
import { SaveProfileStateTool } from '../../src/tools/SaveProfileStateTool.js';

// The tool builds a proxy per call to isolate concurrent agents, so the test
// intercepts construction instead of injecting an instance.
const extensionProxyInstance = vi.hoisted(() => ({}) as Record<string, unknown>);
vi.mock('../../src/services/ExtensionPageProxy.js', () => ({
  ExtensionPageProxy: vi.fn(function ExtensionPageProxyMock() {
    return extensionProxyInstance;
  }),
}));

describe('SaveProfileStateTool', () => {
  let browserService: IBrowserService;
  let profileService: IProfileService;
  let extensionPageProxy: IExtensionPageProxy;
  let tool: SaveProfileStateTool;

  beforeEach(() => {
    browserService = {
      getBrowserByProfile: vi.fn(),
      getBrowser: vi.fn(),
    } as unknown as IBrowserService;
    profileService = {
      saveStorageState: vi.fn().mockResolvedValue(undefined),
    } as unknown as IProfileService;
    for (const key of Object.keys(extensionProxyInstance)) {
      delete extensionProxyInstance[key];
    }
    Object.assign(extensionProxyInstance, {
      setTarget: vi.fn(),
      getStorageState: vi.fn().mockResolvedValue({ cookies: [], origins: [] }),
    });
    extensionPageProxy = extensionProxyInstance as unknown as IExtensionPageProxy;

    tool = new SaveProfileStateTool(profileService, browserService, {} as ExtensionTaskQueue, path, nodeToolFs());
  });

  it('should save extension profile state from the current page', async () => {
    vi.mocked(browserService.getBrowserByProfile).mockReturnValue({
      id: 'browser-1',
      pageIds: new Set(['page-1']),
      currentPageId: 'page-1',
    } as never);

    const result = await tool.execute({ profileName: 'demo' });

    expect(result.isError).toBeFalsy();
    expect(extensionPageProxy.setTarget).toHaveBeenCalledWith('page-1', 'browser-1');
    expect(profileService.saveStorageState).toHaveBeenCalledWith('demo', { cookies: [], origins: [] });
  });
});
