import { randomBytes } from 'node:crypto';
import { once } from 'node:events';
import { mkdir, readFile, rename, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import path from 'node:path';

import { Deferred, Effect, Exit } from 'effect';

export interface NodeCodexOAuthCallbackServer {
  readonly code: Promise<string>;
  close(): void;
}

export interface NodeCodexOAuthListenOptions {
  readonly state: string;
  readonly redirectUri: string;
  readonly callbackHost: string;
  readonly callbackPort: number;
  readonly callbackPath: string;
  readonly parseRedirect: (url: URL) => string;
  readonly matchesState: (supplied: string | null) => boolean;
  readonly signal: AbortSignal | undefined;
}

/** Loopback HTTP callback server for OpenAI Codex OAuth on Node hosts. */
export async function nodeCodexOAuthCallbackServer(
  options: NodeCodexOAuthListenOptions,
): Promise<NodeCodexOAuthCallbackServer> {
  const { redirectUri, callbackHost, callbackPort, callbackPath, parseRedirect, matchesState, signal } = options;
  const server = createServer();
  const codeDeferred = Deferred.makeUnsafe<string, Error>();
  const code = Effect.runPromise(Deferred.await(codeDeferred));
  code.catch(() => undefined);
  server.on('request', (request, response) => {
    const reply = (status: number, text: string): void => {
      response.writeHead(status, { 'content-type': 'text/plain; charset=utf-8', 'cache-control': 'no-store' });
      response.end(text);
    };
    const url = new URL(request.url ?? '/', redirectUri);
    if (request.method !== 'GET' || url.pathname !== callbackPath) return reply(404, 'Not found.');
    try {
      Deferred.doneUnsafe(codeDeferred, Exit.succeed(parseRedirect(url)));
      reply(200, 'Signed in. You can close this page.');
    } catch (error) {
      if (matchesState(url.searchParams.get('state'))) Deferred.doneUnsafe(codeDeferred, Exit.fail(error as Error));
      reply(400, 'Sign-in could not be completed.');
    }
  });
  const listening = once(server, 'listening');
  server.listen({ host: callbackHost, port: callbackPort, exclusive: true });
  await listening;
  const close = (): void => {
    server.close();
    server.closeAllConnections();
  };
  signal?.addEventListener('abort', close, { once: true });
  return { code, close };
}

/** Local filesystem store for Pi's `auth.json` credential map with `0o600` atomic writes. */
export const nodeCodexAuthFileStore = {
  async read<T = Record<string, unknown>>(authPath: string): Promise<T> {
    try {
      const raw = await readFile(authPath, 'utf8');
      const parsed: unknown = JSON.parse(raw);
      if (typeof parsed === 'object' && parsed !== null && !Array.isArray(parsed)) {
        return parsed as T;
      }
      return {} as T;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return {} as T;
      throw error instanceof Error ? error : new Error(String(error));
    }
  },
  async write(authPath: string, entries: Record<string, unknown>): Promise<void> {
    await mkdir(path.dirname(authPath), { recursive: true });
    const tempPath = `${authPath}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    await writeFile(tempPath, `${JSON.stringify(entries, null, 2)}\n`, { mode: 0o600 });
    await rename(tempPath, authPath);
  },
};
