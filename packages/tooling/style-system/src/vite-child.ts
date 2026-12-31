import { Schema } from 'effect';
import { createNodeIpcChildHost, createNodeStyleSystemHost } from './bin/nodeHost';
import { childRequestSchema, type ChildState } from './services/BundlerService/childProtocol';
import type { BaseBundlerService } from './services/BundlerService/BaseBundlerService';
import { ViteReactBundlerService } from './services/BundlerService/ViteReactBundlerService';
import { ViteReactNativeBundlerService } from './services/BundlerService/ViteReactNativeBundlerService';
import { log } from './utils/log';

const ipc = createNodeIpcChildHost();
let bundler: BaseBundlerService | undefined;
let closing = false;
const state = (): ChildState => ({
  url: bundler?.getServerUrl() ?? null,
  port: bundler?.getServerPort() ?? null,
  appPath: bundler?.getCurrentAppPath() ?? null,
});

// The IPC channel is the lifeline: owner exit, including SIGKILL, closes it in the child.
const shutdown = (): void => {
  if (closing) return;
  closing = true;
  setTimeout(() => ipc.exit(1), 1000);
  void Promise.resolve()
    .then(() => bundler?.cleanup())
    .then(
      () => ipc.exit(0),
      () => ipc.exit(1),
    );
};
ipc.onceDisconnect(shutdown);
ipc.onceSignal('SIGTERM', shutdown);
ipc.onceSignal('SIGINT', shutdown);

ipc.onMessage((message: unknown) => {
  if (closing) return;
  const parsed = Schema.decodeUnknownResult(childRequestSchema)(message);
  if (parsed._tag === 'Failure') {
    log.error('Invalid Vite child request.');
    shutdown();
    return;
  }
  const request = parsed.success;
  const execute = async (): Promise<unknown> => {
    if (request.method === 'initialize') {
      if (bundler) throw new Error('Vite child is already initialized.');
      const Service =
        request.params.bundler === 'vite-react-native' ? ViteReactNativeBundlerService : ViteReactBundlerService;
      bundler = new Service({}, request.params.workspaceRoot, createNodeStyleSystemHost());
      return null;
    }
    if (!bundler) throw new Error('Vite child is not initialized.');
    switch (request.method) {
      case 'startDevServer':
        return bundler.startDevServer(request.params);
      case 'serveComponent':
        return bundler.serveComponent(request.params);
      case 'prerenderComponent':
        return bundler.prerenderComponent(request.params);
      case 'cleanup':
        await bundler.cleanup();
        return null;
    }
  };
  const send = (reply: unknown): void => {
    if (!ipc.isConnected() || closing) return;
    ipc.send(reply, (error: Error | null) => {
      if (error) shutdown();
    });
  };
  void execute().then(
    (result) => send({ id: request.id, ok: true, result, state: state() }),
    (cause: unknown) => {
      const error = cause instanceof Error ? cause : new Error(String(cause));
      send({
        id: request.id,
        ok: false,
        error: { name: error.name, message: error.message, stack: error.stack },
        state: state(),
      });
    },
  );
});

if (!ipc.isConnected()) shutdown();
