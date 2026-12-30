import type { SlotDeclaration, WebPluginSlotProps } from '@agimon-ai/po-core/web';

export interface McpSessionServerAction {
  readonly id: string;
  readonly label: string;
  run(serverName: string, props: WebPluginSlotProps): void;
}

function cleanText(value: unknown, maxLength: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > maxLength) return null;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return trimmed;
}

export function parseMcpSessionServerAction(raw: unknown): McpSessionServerAction | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const id = cleanText(record.id, 64);
  const label = cleanText(record.label, 80);
  if (!id || !label || typeof record.run !== 'function') return null;
  return {
    id,
    label,
    run: record.run as McpSessionServerAction['run'],
  };
}

export const mcpSessionServerActionsSlot: SlotDeclaration<McpSessionServerAction> = {
  slot: 'mcp.session-server-actions',
  description: 'Contribute an action item for each outbound MCP server in the session context panel.',
  parse: parseMcpSessionServerAction,
};
