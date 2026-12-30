import { currentLocale, t } from '@agimon-ai/po-core/web';
import { browserTransport } from '@agimon-ai/po-web-security/browser';
import { Data, Effect } from 'effect';

import type { SessionWebComposition } from '../types/hub';

export interface BundleActivationRequest {
  publicKey: string;
  minimumRevision: number;
}

export type WorkerResult = { ok: true; revision?: number } | { ok: false; code: string; message: string };

const PLUGIN_FETCH_MESSAGE = 'po:plugin-fetch';
const PLUGIN_FETCH_RESULT_MESSAGE = 'po:plugin-fetch-result';

interface PluginFetchRequest {
  type: typeof PLUGIN_FETCH_MESSAGE;
  requestId: number;
  path: string;
}

function parsePluginFetchRequest(value: unknown): PluginFetchRequest | undefined {
  if (typeof value !== 'object' || value === null) return undefined;
  const request = value as Partial<PluginFetchRequest>;
  if (
    request.type !== PLUGIN_FETCH_MESSAGE ||
    !Number.isSafeInteger(request.requestId) ||
    typeof request.path !== 'string' ||
    !request.path.startsWith('/api/web-plugins/') ||
    /%(?:2e|2f|5c)/iu.test(request.path)
  ) {
    return undefined;
  }
  // Reject paths that the browser would normalize, including dot segments and backslashes.
  const parsed = URL.parse(request.path, 'https://po.local');
  if (parsed?.pathname !== request.path || parsed.origin !== 'https://po.local') return undefined;
  return request as PluginFetchRequest;
}

async function answerPluginFetch(port: MessagePort, request: PluginFetchRequest): Promise<void> {
  try {
    // The worker elected the relay. A dropped channel must fail, never fall back to an unauthenticated direct fetch.
    if (!browserTransport.active()) throw new Error('The verified relay is no longer active.');
    const response = await browserTransport.fetch(request.path, { cache: 'no-store', credentials: 'include' });
    const body = await response.arrayBuffer();
    port.postMessage(
      {
        type: PLUGIN_FETCH_RESULT_MESSAGE,
        requestId: request.requestId,
        ok: true,
        status: response.status,
        headers: [...response.headers.entries()],
        body,
      },
      [body],
    );
  } catch (error) {
    port.postMessage({
      type: PLUGIN_FETCH_RESULT_MESSAGE,
      requestId: request.requestId,
      ok: false,
      message: error instanceof Error ? error.message : String(error),
    });
  }
}

function isWorkerResult(value: unknown): value is WorkerResult {
  if (typeof value !== 'object' || value === null || !('ok' in value) || typeof value.ok !== 'boolean') return false;
  if (value.ok) return !('revision' in value) || typeof value.revision === 'number';
  return 'code' in value && typeof value.code === 'string' && 'message' in value && typeof value.message === 'string';
}

/** Worker codes stay stable; the page supplies its selected language, not a worker runtime. */
function workerFailureMessage(result: Extract<WorkerResult, { ok: false }>): string {
  if (currentLocale() === 'en') return result.message;
  switch (result.code) {
    case 'trust-reset':
      return t('webClient.worker.trustReset', 'Bundle trust was reset.');
    case 'no-pin':
      return t('webClient.worker.noPin', 'No trusted cockpit signing key is pinned.');
    case 'signer-mismatch':
      return t('webClient.worker.signerMismatch', 'The signing key does not match the trusted cockpit key.');
    case 'manifest-verification':
      return t('webClient.worker.manifestVerification', 'The signed manifest was refused.');
    case 'revision-conflict':
      return t('webClient.worker.revisionConflict', 'A revision was reused for different bytes.');
    case 'asset-unknown':
      return t('webClient.worker.assetUnknown', 'The requested plugin asset is not in the signed manifest.');
    case 'asset-verification':
      return t('webClient.worker.assetVerification', 'The downloaded asset could not be verified.');
    case 'manifest-fetch':
      return t('webClient.worker.manifestFetch', 'The signed manifest could not be downloaded.');
    case 'invalid-request':
      return t('webClient.worker.invalidRequest', 'The worker request was malformed.');
    case 'trust-changed':
      return t('webClient.worker.trustChanged', 'The pinned bundle changed.');
    case 'revalidation-failed':
      return t('webClient.worker.revalidationFailed', 'The pinned bundle could not be checked.');
    default:
      return result.message;
  }
}

async function activeWorker(): Promise<ServiceWorker> {
  if (!('serviceWorker' in navigator))
    throw new Error(t('webClient.worker.unavailable', 'The trusted service worker is unavailable.'));
  class WorkerReadyFailure extends Data.TaggedError('WorkerReadyFailure')<{ original: unknown }> {}
  const registrationResult = await Effect.runPromise(
    Effect.result(
      Effect.tryPromise({
        try: () => navigator.serviceWorker.ready,
        catch: (original) => new WorkerReadyFailure({ original }),
      }).pipe(
        Effect.timeoutOrElse({
          duration: 10_000,
          orElse: () =>
            Effect.fail(
              new WorkerReadyFailure({
                original: new Error(t('webClient.worker.notReady', 'The trusted service worker is not ready.')),
              }),
            ),
        }),
      ),
    ),
  );
  if (registrationResult._tag === 'Failure') throw registrationResult.failure.original;
  const registration = registrationResult.success;
  const serviceWorker = registration.active ?? registration.waiting ?? registration.installing;
  if (serviceWorker === null)
    throw new Error(t('webClient.worker.unavailable', 'The trusted service worker is unavailable.'));
  return serviceWorker;
}

async function requestWorker(message: object): Promise<WorkerResult> {
  const serviceWorker = await activeWorker();
  const channel = new MessageChannel();
  return await Effect.runPromise(
    Effect.callback<WorkerResult>((resume) => {
      const cleanup = (): void => {
        window.clearTimeout(timeout);
        channel.port1.removeEventListener('message', onMessage);
        channel.port1.close();
      };
      const timeout = window.setTimeout(() => {
        cleanup();
        resume(
          Effect.succeed({
            ok: false,
            code: 'worker-timeout',
            message: t('webClient.worker.timeout', 'The trusted service worker did not answer.'),
          }),
        );
      }, 120_000);
      const onMessage = (event: MessageEvent<unknown>): void => {
        const isPluginFetch =
          typeof event.data === 'object' &&
          event.data !== null &&
          (event.data as { type?: unknown }).type === PLUGIN_FETCH_MESSAGE;
        if (isPluginFetch) {
          const pluginFetch = parsePluginFetchRequest(event.data);
          if (pluginFetch !== undefined) {
            void answerPluginFetch(channel.port1, pluginFetch);
          } else {
            const requestId = (event.data as { requestId?: unknown }).requestId;
            channel.port1.postMessage({
              type: PLUGIN_FETCH_RESULT_MESSAGE,
              requestId: Number.isSafeInteger(requestId) ? requestId : -1,
              ok: false,
              message: 'The trusted service worker requested an invalid plugin path.',
            });
          }
          return;
        }
        cleanup();
        resume(
          Effect.succeed(
            isWorkerResult(event.data)
              ? event.data.ok
                ? event.data
                : { ...event.data, message: workerFailureMessage(event.data) }
              : {
                  ok: false,
                  code: 'invalid-worker-response',
                  message: t('webClient.worker.invalidResponse', 'The trusted service worker returned invalid data.'),
                },
          ),
        );
      };
      channel.port1.addEventListener('message', onMessage);
      channel.port1.start();
      serviceWorker.postMessage(message, [channel.port2]);
      return Effect.sync(cleanup);
    }),
  );
}

export async function activateVerifiedBundle(request: BundleActivationRequest): Promise<WorkerResult> {
  return await requestWorker({ type: 'po:activate-bundle', ...request });
}

export async function activateVerifiedPluginComposition(composition: SessionWebComposition): Promise<WorkerResult> {
  return await requestWorker({
    type: 'po:activate-plugin-composition',
    compositionId: composition.id,
    revision: composition.revision,
    manifestUrl: composition.manifestUrl,
    rawAssetBaseUrl: composition.rawAssetBaseUrl,
    verifiedAssetBaseUrl: composition.verifiedAssetBaseUrl,
    assetPaths: composition.assetPaths,
    relayThroughClient: browserTransport.active(),
  });
}

export async function refreshVerifiedBundle(): Promise<WorkerResult> {
  return await requestWorker({ type: 'po:refresh-bundle' });
}

export async function resetBundleTrust(): Promise<WorkerResult> {
  return await requestWorker({ type: 'po:reset-bundle-trust' });
}
