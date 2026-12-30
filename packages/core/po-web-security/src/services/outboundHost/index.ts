// Host-neutral outbound policy for fetches a server makes for a person (remote MCP, page rendering).
// Uses only URL, fetch and streams, so the same code runs on Node and workerd.
import { OutboundRefusedError } from '../../dataTypes/OutboundRefusedError';
import type { GuardedFetchOptions, OutboundHostPolicy } from './type';

/** Cloud metadata endpoints reachable by name. Their IP forms are refused as IP literals. */
const METADATA_HOSTS = new Set([
  'metadata',
  'metadata.google.internal',
  'metadata.goog',
  'instance-data',
  'instance-data.ec2.internal',
  'metadata.azure.com',
  'metadata.platformequinix.com',
  'metadata.tencentyun.com',
  'metadata.oraclecloud.com',
]);
/** Refused with all subdomains: loopback and private names, and other tenants' Workers. */
const BLOCKED_SUFFIXES = ['localhost', 'local', 'internal', 'home.arpa', 'workers.dev'];
const IPV4_LITERAL = /^\d{1,3}(?:\.\d{1,3}){3}$/u;

function within(host: string, suffix: string): boolean {
  return host === suffix || host.endsWith(`.${suffix}`);
}

/**
 * The registrable-looking zone of an origin: its last two labels. Refusing it over-blocks under a
 * multi-label public suffix such as `co.uk`, which is the safe direction.
 */
export function ownZone(origin: string): string {
  const host = new URL(origin).hostname.replace(/\.$/u, '').toLowerCase();
  return host.split('.').slice(-2).join('.');
}

/** Why the policy refuses this destination, or undefined when it may be fetched. */
export function outboundHostRefusal(target: string | URL, policy: OutboundHostPolicy): string | undefined {
  let url: URL;
  try {
    url = new URL(target);
  } catch {
    return 'Destination is not a valid URL.';
  }
  if (!(policy.protocols as readonly string[]).includes(url.protocol))
    return `Destination must use ${policy.protocols.join(' or ')}.`;
  if (url.username || url.password) return 'Destination must not carry credentials in the URL.';
  const host = url.hostname.replace(/\.$/u, '').toLowerCase();
  // WHATWG parsing already turns decimal, octal and hex IPv4 forms into dotted quads.
  if (host.startsWith('[') || IPV4_LITERAL.test(host)) return 'Destination must be a host name, not an IP address.';
  if (!host.includes('.')) return 'Destination must be a fully qualified host name.';
  if (METADATA_HOSTS.has(host)) return 'Destination is a cloud metadata host.';
  if (BLOCKED_SUFFIXES.some((suffix) => within(host, suffix))) return 'Destination is a private or reserved host.';
  if (policy.blockedHosts?.some((blocked) => blocked && within(host, blocked.toLowerCase())))
    return "Destination is inside this service's own zone.";
  return undefined;
}

function capped(body: ReadableStream<Uint8Array>, maxBytes: number): ReadableStream<Uint8Array> {
  let total = 0;
  return body.pipeThrough(
    new TransformStream<Uint8Array, Uint8Array>({
      transform(chunk, controller) {
        total += chunk.byteLength;
        if (total > maxBytes)
          controller.error(new OutboundRefusedError({ message: `Response exceeds ${maxBytes} bytes.` }));
        else controller.enqueue(chunk);
      },
    }),
  );
}

/**
 * A fetch that checks every destination against the policy, refuses redirects instead of following
 * them to an unchecked host, aborts after `timeoutMs`, and errors a body past `maxBytes`.
 */
export function guardedFetch(options: GuardedFetchOptions): typeof fetch {
  const inner = options.fetch ?? fetch;
  return async (input, init) => {
    const request = new Request(input, init);
    const refusal = outboundHostRefusal(request.url, options);
    if (refusal) throw new OutboundRefusedError({ message: refusal });
    const signal = AbortSignal.any([request.signal, AbortSignal.timeout(options.timeoutMs)]);
    const response = await inner(request, { redirect: 'manual', signal });
    if (response.type === 'opaqueredirect' || (response.status >= 300 && response.status < 400)) {
      await response.body?.cancel();
      throw new OutboundRefusedError({ message: 'Redirects are refused.' });
    }
    const length = Number(response.headers.get('content-length') ?? '0');
    if (length > options.maxBytes) {
      await response.body?.cancel();
      throw new OutboundRefusedError({ message: `Response exceeds ${options.maxBytes} bytes.` });
    }
    if (!response.body) return response;
    return new Response(capped(response.body, options.maxBytes), {
      status: response.status,
      statusText: response.statusText,
      headers: response.headers,
    });
  };
}
