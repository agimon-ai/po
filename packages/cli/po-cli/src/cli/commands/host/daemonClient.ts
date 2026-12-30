import { piAgentDirectory } from '@agimon-ai/po-core/piSettings';
import { Effect, Layer } from 'effect';
import { FetchHttpClient, HttpClient, HttpClientRequest } from 'effect/http';

import { cliHost } from '../../../bin/hostBootstrap';
import { readHostControl } from '../../../builders/server/hostControlDescriptor';

export async function daemonClient(environment: Record<string, string | undefined>) {
  const home = environment.HOME ?? cliHost.runtime.homeDirectory;
  if (!home) throw new Error('Host control requires an admitted home directory.');
  const { port, hostControlToken } = await readHostControl(
    cliHost.hostControlFiles,
    cliHost.path.join(piAgentDirectory(environment, home, cliHost.path), 'server'),
  );
  return async function request<T>(route: string, body?: object): Promise<T> {
    return cliHost.run(
      Effect.gen(function* () {
        const client = yield* HttpClient.HttpClient;
        const base = (body ? HttpClientRequest.post : HttpClientRequest.get)(
          'http://127.0.0.1:' + port + '/api/remote/' + route,
        ).pipe(
          HttpClientRequest.setHeaders({
            'x-po-host-control': hostControlToken,
            'x-po-csrf': '1',
            'content-type': 'application/json',
          }),
        );
        const request = body ? HttpClientRequest.bodyText(base, JSON.stringify(body), 'application/json') : base;
        const response = yield* client.execute(request);
        if (response.status < 200 || response.status >= 300) {
          throw new Error('Host control refused.');
        }
        return (yield* response.json) as T;
      }).pipe(
        Effect.provide(
          Layer.mergeAll(FetchHttpClient.layer, Layer.succeed(FetchHttpClient.RequestInit, { redirect: 'error' })),
        ),
        Effect.provideService(HttpClient.TracerPropagationEnabled, false),
      ),
      { signal: AbortSignal.timeout(30000) },
    );
  };
}
