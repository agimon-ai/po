import type { SessionFrameSender } from '@agimon-ai/po-core/web';

/** Requests authorization through Pi's command frame, never through a shell. */
export function requestMcpSessionAuthorization(
  sendSessionFrame: SessionFrameSender,
  sessionId: string,
  serverName: string,
): void {
  sendSessionFrame(sessionId, { type: 'prompt', message: `/mcp auth ${serverName}` });
}

/** Disconnects the server from this session only; its saved credentials are kept. */
export function requestMcpSessionDisconnect(
  sendSessionFrame: SessionFrameSender,
  sessionId: string,
  serverName: string,
): void {
  sendSessionFrame(sessionId, { type: 'prompt', message: `/mcp disconnect ${serverName}` });
}

/** Disconnects this session and clears the shared scoped credential, retaining configuration. */
export function requestMcpSessionUnauthorize(
  sendSessionFrame: SessionFrameSender,
  sessionId: string,
  serverName: string,
): void {
  sendSessionFrame(sessionId, { type: 'prompt', message: `/mcp unauthorize ${serverName}` });
}

/** Turns this session's own "run tools that change data without asking" switch on or off. */
export function requestMcpSessionAutoApprove(
  sendSessionFrame: SessionFrameSender,
  sessionId: string,
  enabled: boolean,
): void {
  sendSessionFrame(sessionId, { type: 'prompt', message: `/mcp approve ${enabled ? 'on' : 'off'}` });
}
