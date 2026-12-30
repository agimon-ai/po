import type { CallToolResult } from '../../protocol/messages.js';
import { acquireDebuggerSession, type ReleaseDebuggerSession } from '../../utils/debuggerSession.js';

const DEFAULT_PAPER_FORMAT = 'Letter';
const A4_WIDTH_INCHES = 8.27;
const A4_HEIGHT_INCHES = 11.69;

export async function pdfHandler(
  args: Record<string, unknown>,
  _context: unknown,
  tabId?: number,
): Promise<CallToolResult> {
  if (!tabId) {
    return {
      content: [{ type: 'text', text: 'No active tab' }],
      isError: true,
    };
  }

  let releaseDebugger: ReleaseDebuggerSession | undefined;
  try {
    releaseDebugger = await acquireDebuggerSession(tabId);

    const result = (await globalThis.chrome.debugger.sendCommand({ tabId }, 'Page.printToPDF', {
      printBackground: args.printBackground ?? false,
      landscape: args.landscape ?? false,
      scale: typeof args.scale === 'number' ? args.scale : 1,
      paperWidth: args.format === 'A4' ? A4_WIDTH_INCHES : undefined,
      paperHeight: args.format === 'A4' ? A4_HEIGHT_INCHES : undefined,
      preferCSSPageSize: args.format !== DEFAULT_PAPER_FORMAT,
    })) as { data?: string };

    await releaseDebugger();

    if (!result.data) {
      return {
        content: [{ type: 'text', text: 'PDF generation returned no data' }],
        isError: true,
      };
    }

    return {
      content: [{ type: 'text', text: JSON.stringify({ pdfBase64: result.data }) }],
    };
  } catch (error) {
    await releaseDebugger?.();

    return {
      content: [{ type: 'text', text: error instanceof Error ? error.message : 'PDF generation failed' }],
      isError: true,
    };
  }
}
