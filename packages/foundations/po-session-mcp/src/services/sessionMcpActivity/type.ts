import type { SessionMcpActivitySnapshot, SessionMcpInvocation } from '../../types/sessionMcpActivity';

/** One page of a session's recorded calls, newest first. */
export type SessionMcpHistory = Pick<SessionMcpActivitySnapshot, 'calls' | 'total' | 'nextBefore'>;

/** Routes await reads and close so queued saves are visible and drained before shutdown. */
export interface SessionMcpActivityLedger {
  record(workspaceId: string, sessionId: string, clientName: string, invocation: SessionMcpInvocation): void;
  read(workspaceId: string, sessionId: string, before?: number): SessionMcpHistory | Promise<SessionMcpHistory>;
  close(): void | Promise<void>;
}
