import type { PoDnsAddress, PoHostNetworkService } from '@agimon-ai/po-contract';
import { Cause, Effect, Exit, Result } from 'effect';
import { Base64 } from 'effect/encoding';

import { type McpRunner, resolveMcpRunner } from '../mcpRunner';

const MAX_BYTES = 25 * 1024 * 1024;
/** Conservative public-address allowlist. IPv6 is limited to global unicast, excluding special ranges. */
export function isPublicAddress(address: string): boolean {
  if (/^(?:[0-9]{1,3}\.){3}[0-9]{1,3}$/u.test(address)) {
    if (address.split('.').some((part) => Number(part) > 255 || String(Number(part)) !== part)) return false;
    const [a, b] = address.split('.').map(Number);
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0 || b === 2)) ||
      (a === 198 && (b === 18 || b === 19 || b === 51)) ||
      (a === 203 && b === 0)
    );
  }
  return (
    /^[23][0-9a-f]{3}:[0-9a-f:.]+$/iu.test(address) &&
    !/^(2001:|2002:|3fff:)/iu.test(address) &&
    URL.canParse('https://[' + address + ']/')
  );
}

async function resolveAddresses(
  network: PoHostNetworkService,
  hostname: string,
  signal: AbortSignal,
  runner?: McpRunner,
): Promise<readonly PoDnsAddress[]> {
  // URL already canonicalized IP literals, including non-decimal IPv4 forms.
  if (hostname.startsWith('[')) return [{ address: hostname.slice(1, -1), family: 6 }];
  if (/^[0-9.]+$/u.test(hostname)) return [{ address: hostname, family: 4 }];
  if (!network.resolveDns) throw new Error('Host DNS resolution is unavailable.');
  // Host lookups may not be interruptible until the OS resolver returns.
  const resolveDns = network.resolveDns.bind(network);
  const exit = await resolveMcpRunner(runner).runExit(
    Effect.tryPromise(() => resolveDns(hostname, signal)),
    { signal },
  );
  if (Exit.isSuccess(exit)) return exit.value;
  if (Cause.hasInterruptsOnly(exit.cause)) throw signal.reason;
  const failure = Cause.squash(exit.cause);
  throw Cause.isUnknownError(failure) ? failure.cause : failure;
}

export async function downloadPublicFile(
  network: PoHostNetworkService | undefined,
  input: string,
  cancellation?: AbortSignal,
  runner?: McpRunner,
): Promise<Uint8Array> {
  if (!network?.pinnedFetch) throw new Error('Host pinned downloads are unavailable.');
  const signal = AbortSignal.any([AbortSignal.timeout(30_000), ...(cancellation ? [cancellation] : [])]);
  let url = new URL(input);
  for (let redirects = 0; ; redirects += 1) {
    signal.throwIfAborted();
    if (url.protocol !== 'https:' || url.username || url.password)
      throw new Error('Only public HTTPS URLs without credentials are accepted.');
    const addresses = await resolveAddresses(network, url.hostname, signal, runner);
    signal.throwIfAborted();
    if (
      !addresses.length ||
      addresses.some(({ address, family }) => family !== (address.includes(':') ? 6 : 4) || !isPublicAddress(address))
    )
      throw new Error('URL must resolve only to public addresses.');
    const response = await network.pinnedFetch(url.href, addresses[0], signal);
    if ([301, 302, 303, 307, 308].includes(response.status)) {
      await response.body?.cancel();
      const location = response.headers.get('location');
      if (redirects >= 3 || !location) throw new Error('Too many redirects or missing redirect location.');
      url = new URL(location, url);
      continue;
    }
    const length = response.headers.get('content-length');
    if (response.status !== 200 || Number(length) > MAX_BYTES) {
      await response.body?.cancel();
      throw new Error('Download refused: status or size limit.');
    }
    const chunks: Uint8Array[] = [];
    let size = 0;
    if (response.body) {
      for await (const chunk of response.body) {
        signal.throwIfAborted();
        size += chunk.byteLength;
        if (size > MAX_BYTES) throw new Error('Download exceeds 25 MiB.');
        chunks.push(chunk);
      }
    }
    signal.throwIfAborted();
    if (length !== null && size !== Number(length)) throw new Error('Download response was interrupted.');
    const bytes = new Uint8Array(size);
    let offset = 0;
    for (const chunk of chunks) {
      bytes.set(chunk, offset);
      offset += chunk.length;
    }
    return bytes;
  }
}

export function decodeFileBase64(data: string): Uint8Array {
  if (
    data.length > 4 * Math.ceil((5 * 1024 * 1024) / 3) ||
    data.length % 4 !== 0 ||
    !/^[A-Za-z0-9+/]*={0,2}$/u.test(data)
  )
    throw new Error('Invalid or oversized base64 file.');
  const size = (data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
  if (size < 0 || (data.includes('=') && data.length < 4)) throw new Error('Invalid base64 padding.');
  if (size > 5 * 1024 * 1024) throw new Error('Base64 file exceeds 5 MiB.');
  return Result.getOrThrow(Base64.decode(data));
}
