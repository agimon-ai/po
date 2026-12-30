import type { SlotDeclaration } from '@agimon-ai/po-core/web';

export interface SessionMcpRemoteAccessAction {
  readonly label: string;
  open(): Promise<{ outcome: 'closed' | 'unavailable' }>;
}

function cleanLabel(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 80) return null;
  for (let i = 0; i < trimmed.length; i++) {
    const code = trimmed.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return null;
  }
  return trimmed;
}

export function parseSessionMcpRemoteAccessAction(raw: unknown): SessionMcpRemoteAccessAction | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const record = raw as Record<string, unknown>;
  const label = cleanLabel(record.label);
  if (!label || typeof record.open !== 'function') return null;
  return {
    label,
    open: record.open as SessionMcpRemoteAccessAction['open'],
  };
}

export const sessionMcpRemoteAccessActionSlot: SlotDeclaration<SessionMcpRemoteAccessAction> = {
  slot: 'session-mcp.remote-access-action',
  description: 'Open host Remote Access controls from Connect MCP when remote access is off.',
  parse: parseSessionMcpRemoteAccessAction,
};
