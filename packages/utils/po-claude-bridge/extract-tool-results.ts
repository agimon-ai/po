// Tool-result extraction: walks the context tail to collect this turn's
// tool results. Ported from pi-claude-bridge verbatim.

export type McpContent = Array<{ type: 'text'; text: string } | { type: 'image'; data: string; mimeType: string }>;

export interface McpResult {
  content: McpContent;
  isError?: boolean;
  toolCallId?: string;
  [key: string]: unknown;
}

export function toolResultToMcpContent(
  content: string | Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
): McpContent {
  if (typeof content === 'string') return [{ type: 'text', text: content || '' }];
  if (!Array.isArray(content)) return [{ type: 'text', text: '' }];
  const blocks: McpContent = [];
  for (const block of content) {
    if (block.type === 'text' && block.text) blocks.push({ type: 'text', text: block.text });
    else if (block.type === 'image' && block.data && block.mimeType)
      blocks.push({
        type: 'image',
        data: block.data,
        mimeType: block.mimeType,
      });
  }
  return blocks.length ? blocks : [{ type: 'text', text: '' }];
}

// Returns { results, stopIdx } so callers can log the walk boundary.
export function extractAllToolResults(
  messages: Array<{
    role: string;
    content?: unknown;
    toolCallId?: string;
    isError?: boolean;
    [key: string]: unknown;
  }>,
): { results: McpResult[]; stopIdx: number } {
  const results: McpResult[] = [];
  let stopIdx = -1;
  for (let i = messages.length - 1; i >= 0; i--) {
    const msg = messages[i];
    if (msg.role === 'toolResult') {
      results.unshift({
        content: toolResultToMcpContent(
          msg.content as string | Array<{ type: string; text?: string; data?: string; mimeType?: string }>,
        ),
        isError: msg.isError as boolean | undefined,
        toolCallId: msg.toolCallId as string | undefined,
      });
    } else if (msg.role === 'assistant') {
      stopIdx = i;
      break;
    }
    // user messages: skip (steer/followUp injected mid-tool-execution)
  }
  return { results, stopIdx };
}

/** A host tool result written because the run was stopped, not by the tool. */
export function isAbortedToolResult(result: McpResult): boolean {
  if (!result.isError) return false;
  const text = result.content.map((block) => (block.type === 'text' ? block.text : '')).join('');
  return text.length < 200 && /\baborted\b/i.test(text);
}
