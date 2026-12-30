import { useEffect, useState } from 'react';

import { mcpSession } from '../../../../../../../generated/client';
import {
  parseMcpSessionAuthStatus,
  type McpSessionAuthStatusItem,
  type McpSessionServerList,
} from '../../../../../../types/webMcp';

export function sessionLabel(id?: string, label?: string) {
  if (id === 'default') return 'Default';
  const display = label?.trim() || id;
  return display && !/[a-f0-9]{8}-(?:[a-f0-9]{4}-){3}[a-f0-9]{12}/iu.test(display) ? display : undefined;
}

export function useMcpInventory(sessionId: string | null, status?: string) {
  const [revision, refresh] = useState(0);
  const key = JSON.stringify([sessionId, status, revision]);
  const [result, setResult] = useState<{ key: string; data?: McpSessionServerList }>();
  useEffect(() => {
    if (!sessionId) return;
    const controller = new AbortController();
    const { signal } = controller;
    let timer: ReturnType<typeof setTimeout> | undefined;
    const load = async (attempt: number) => {
      try {
        const reply = await mcpSession.session(sessionId).sessionServers({ signal });
        if (signal.aborted) return;
        if (reply.ok && Array.isArray(reply.data.servers)) {
          setResult({ key, data: reply.data });
          return;
        }
        if (!reply.ok && (reply.status === 404 || reply.status === 503) && attempt < 2) {
          timer = setTimeout(() => void load(attempt + 1), 250 * 2 ** attempt);
          return;
        }
      } catch {
        // Missing session routes and transport failures both leave a retryable read.
        if (signal.aborted) return;
      }
      setResult({ key });
    };
    void load(0);
    const focus = () => refresh((r) => r + 1);
    window.addEventListener('focus', focus);
    return () => {
      controller.abort();
      clearTimeout(timer);
      window.removeEventListener('focus', focus);
    };
  }, [key, sessionId]);
  const current = result?.key === key ? result : undefined;
  const data = current?.data;
  const live = parseMcpSessionAuthStatus(status) ?? [];
  const servers: McpSessionAuthStatusItem[] =
    data?.servers.map((server) => {
      const event = live.find((item) => item.name === server.name && item.state === server.state);
      if (!event) return server;
      const tools =
        server.tools?.map((tool) => ({
          ...tool,
          tokens:
            event.tools?.find((other) => other.piName === tool.piName && other.name === tool.name)?.tokens ??
            tool.tokens,
        })) ?? event.tools;
      return { ...event, ...server, tools };
    }) ?? live;
  return {
    data,
    servers,
    loading: !!sessionId && !current,
    failed: !!current && !data,
    revision,
    retry: () => refresh((r) => r + 1),
  };
}
