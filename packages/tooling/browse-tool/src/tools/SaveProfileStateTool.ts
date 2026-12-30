import type { CallToolResult } from '@modelcontextprotocol/server';
import type { Path } from 'effect';
import { z } from 'zod';

import type { IBrowserService } from '../services/BrowserService.js';
import { type ExtensionPageFs, ExtensionPageProxy } from '../services/ExtensionPageProxy.js';
import type { ExtensionTaskQueue } from '../services/ExtensionTaskQueue.js';
import type { IProfileService } from '../services/ProfileService.js';
import type { Tool, ToolDefinition } from '../types/index.js';

export interface SaveProfileStateToolInput {
  profileName: string;
  browserId?: string;
}

export const SaveProfileStateToolInputSchema = z.object({
  profileName: z.string().describe('Profile to save state into'),
  browserId: z.string().optional().describe('Browser to read state from'),
});

export class SaveProfileStateTool implements Tool<SaveProfileStateToolInput> {
  static readonly TOOL_NAME = 'browser_save_profile_state';

  constructor(
    private readonly profileService: IProfileService,
    private readonly browserService: IBrowserService,
    private readonly extensionTaskQueue: ExtensionTaskQueue,
    private readonly paths: Pick<Path.Path, 'dirname'>,
    private readonly fs: ExtensionPageFs,
  ) {}

  getInputSchema(): z.ZodObject<z.ZodRawShape> {
    return SaveProfileStateToolInputSchema;
  }

  getDefinition(): ToolDefinition {
    return {
      name: SaveProfileStateTool.TOOL_NAME,
      description: 'Saves the current browser state to the named profile for reuse across future launches.',
      inputSchema: z.toJSONSchema(SaveProfileStateToolInputSchema, { reused: 'inline' }),
    };
  }

  async execute(input: SaveProfileStateToolInput): Promise<CallToolResult> {
    try {
      const browser = input.browserId
        ? this.browserService.getBrowser(input.browserId)
        : this.browserService.getBrowserByProfile(input.profileName);
      if (!browser) {
        throw new Error(`Browser for profile "${input.profileName}" not found`);
      }

      if (browser.context) {
        const storageState = await browser.context.storageState();
        await this.profileService.saveStorageState(input.profileName, storageState as Record<string, unknown>);
      } else {
        const pageId = browser.currentPageId ?? [...browser.pageIds][0];
        if (!pageId) {
          throw new Error(`Browser "${browser.id}" has no active page`);
        }

        // Built per call: a shared proxy carries one target, so a concurrent
        // agent could retarget it mid-await and we would save its cookies here.
        const extensionPageProxy = new ExtensionPageProxy(this.extensionTaskQueue, this.paths, this.fs);
        extensionPageProxy.setTarget(pageId, browser.id);
        const storageState = await extensionPageProxy.getStorageState();
        await this.profileService.saveStorageState(input.profileName, storageState);
      }

      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({ profileName: input.profileName, browserId: browser.id, saved: true }, null, 2),
          },
        ],
      };
    } catch (error) {
      return {
        content: [{ type: 'text', text: error instanceof Error ? error.message : String(error) }],
        isError: true,
      };
    }
  }
}
