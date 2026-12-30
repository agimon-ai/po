import {
  isRegistryError,
  isRegistryRequest,
  isRegistryResponse,
  REGISTRY_API_PREFIX,
  registryOperations,
  type RegistryOperation,
} from '@agimon-ai/po-contract/registry';

import type { CliIncomingRequest, CliServerResponse } from '../../bin/hostBootstrap';
import { RequestBodyTooLargeError } from '../../dataTypes/headlessServerErrors';
import { json, readBody, registryAuthorized } from './headlessServerHttp';
import type { HeadlessRequestState } from './headlessServerState';

export async function handleRegistryRoute(
  state: HeadlessRequestState,
  request: CliIncomingRequest,
  response: CliServerResponse,
  url: URL,
): Promise<void> {
  const { host, hostControlToken, hostRegistries } = state.options;
  if (
    !hostRegistries ||
    (host ?? '127.0.0.1') !== '127.0.0.1' ||
    !registryAuthorized(request, hostControlToken) ||
    state.accountRelayOf(request) !== undefined
  )
    return json(response, 403, { code: 'PO_REGISTRY_UNAUTHORIZED', message: 'Registry access denied.' });

  const op = url.pathname.slice(REGISTRY_API_PREFIX.length) as RegistryOperation;
  if (!Object.hasOwn(registryOperations, op) || request.url !== registryOperations[op].path)
    return json(response, 404, { error: 'Unknown registry operation.' });
  if (request.method !== registryOperations[op].method) return json(response, 405, { error: 'Expected POST.' });
  const contentType = request.headers['content-type'];
  if (typeof contentType !== 'string' || contentType.split(';')[0]?.trim().toLowerCase() !== 'application/json')
    return json(response, 415, { error: 'Expected JSON.' });

  let body: unknown;
  try {
    body = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(await readBody(request, 16384)));
  } catch (error) {
    return json(response, error instanceof RequestBodyTooLargeError ? 413 : 400, { error: 'Invalid registry body.' });
  }
  if (!isRegistryRequest(op, body)) return json(response, 400, { error: 'Invalid registry request.' });
  try {
    const result = await hostRegistries.dispatch(op, body);
    if (isRegistryResponse(op, result)) return json(response, 200, result);
  } catch (error) {
    // Only transmit contract codes, never a backend message containing paths or secrets.
    const code = error && typeof error === 'object' && 'code' in error ? error.code : undefined;
    const failure = { code, message: 'Registry operation failed.' };
    if (isRegistryError(failure)) {
      const status =
        failure.code === 'PO_REGISTRY_UNAUTHORIZED'
          ? 403
          : failure.code === 'PO_REGISTRY_CONFLICT' || failure.code === 'PO_REGISTRY_STALE_LEASE'
            ? 409
            : 503;
      return json(response, status, failure);
    }
  }
  return json(response, 503, { code: 'PO_SERVER_UNAVAILABLE', message: 'Registry unavailable.' });
}
