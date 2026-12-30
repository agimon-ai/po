/**
 * List Shared Components CLI Command
 */

import { createPrint } from '../utils/print';
import { Command } from 'commander';
import { createNodeStyleSystemHost } from '../bin/nodeHost';
import { createContainer } from '../container';
import { STYLE_SYSTEM_TYPES } from '../container/types';
import { ListSharedComponentsTool } from '../tools/ListSharedComponentsTool';

interface ListSharedComponentsOptions {
  cursor?: string;
}

export const listSharedComponentsCommand = new Command('list-shared-components')
  .description('List all shared UI components available in the design system')
  .option('-c, --cursor <cursor>', 'Pagination cursor to fetch the next page')
  .action(async (options: ListSharedComponentsOptions): Promise<void> => {
    const host = createNodeStyleSystemHost();
    const print = createPrint(host);
    try {
      const container = createContainer({ host });
      const tool = container.get<ListSharedComponentsTool>(STYLE_SYSTEM_TYPES.ListSharedComponentsTool);
      const result = await tool.execute({ cursor: options.cursor });

      if (result.isError) {
        const firstContent = result.content[0];
        const errorText = firstContent?.type === 'text' ? firstContent.text : 'Unknown error';
        throw new Error(errorText);
      }

      const firstContent = result.content[0];
      print.info(firstContent?.type === 'text' ? firstContent.text : '');
    } catch (error) {
      print.error('Error listing shared components:', error instanceof Error ? error.message : String(error));
      host.process?.exit?.(1);
    }
  });
