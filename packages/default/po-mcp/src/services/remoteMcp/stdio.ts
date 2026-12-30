import { parseJSONRPCMessage, type Transport } from '@modelcontextprotocol/client';

import type { ApprovedStdioServer } from './type';

export function approvedStdioTransport(
  server: ApprovedStdioServer,
  sessionId: string | undefined,
  signal: AbortSignal,
  maxBytes: number,
  beforeDispatch?: () => Promise<void>,
): Transport {
  const { authority, actor, orgId, incarnation, workspaceRevision, approvedOperation, name } = server;
  const denied = () => new Error('MCP stdio operation unavailable.');
  if (
    !sessionId ||
    server.sessionId !== sessionId ||
    server.trustClass !== 'trusted-session' ||
    !Number.isSafeInteger(incarnation) ||
    incarnation < 1 ||
    ![authority, actor, orgId, workspaceRevision, approvedOperation, name].every(
      (field) => typeof field === 'string' && field.trim(),
    )
  )
    throw denied();
  let channel: Awaited<ReturnType<ApprovedStdioServer['open']>> | undefined;
  let closed = false;
  const check = async () => {
    signal.throwIfAborted();
    await beforeDispatch?.();
    if (closed || signal.aborted || (await server.verify(signal)) !== true || closed || signal.aborted) throw denied();
  };
  const stop = () => {
    void transport.close().catch(() => transport.onerror?.(denied()));
  };
  const stdout = (line: string) => {
    if (closed || signal.aborted) return;
    try {
      if (line.length > maxBytes || new TextEncoder().encode(line).length > maxBytes) throw denied();
      transport.onmessage?.(parseJSONRPCMessage(JSON.parse(line)));
    } catch {
      transport.onerror?.(denied());
      stop();
    }
  };
  const transport: Transport = {
    async start() {
      await check();
      signal.addEventListener('abort', stop, { once: true });
      try {
        channel = await server.open(signal, stdout, stop);
        if (closed) {
          await channel.close();
          throw denied();
        }
      } catch {
        await transport.close();
        throw denied();
      }
    },
    async send(message) {
      try {
        await check();
        if (!channel) throw denied();
        await channel.write(JSON.stringify(message) + '\n');
      } catch {
        stop();
        throw denied();
      }
    },
    async close() {
      if (closed) return;
      closed = true;
      signal.removeEventListener('abort', stop);
      transport.onclose?.();
      await channel?.close();
    },
  };
  return transport;
}
