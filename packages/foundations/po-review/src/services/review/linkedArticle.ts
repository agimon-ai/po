import { guardedFetch, outboundHostRefusal, OutboundRefusedError } from '@agimon-ai/po-web-security/outboundHost';
import { Parser } from 'htmlparser2';
import { Address4, Address6 } from 'ip-address';

import type { ActiveReviewRule, ReviewServiceOptions, WebReadDiagnostic } from './type';

const POLICY = { protocols: ['https:'], timeoutMs: 5000, maxBytes: 1024 * 1024 } as const;

/** Only configured, plain article paths from the original text can opt into a live read. */
export function linkedSources(text: string, rules: readonly ActiveReviewRule[]): string[] {
  const prefixes = rules.flatMap((rule) => rule.openLinkedSources ?? []);
  if (!prefixes.length) return [];
  const links = new Set<string>();
  for (const [token] of text.matchAll(/https:\/\/[^\s<>"']+/gu)) {
    const url = token.replace(/[.,;!:)\]]+$/u, '');
    if (
      prefixes.some((prefix) => url.startsWith(prefix) && /^[a-zA-Z0-9_/-]+$/u.test(url.slice(prefix.length))) &&
      !outboundHostRefusal(url, POLICY)
    )
      links.add(url);
  }
  return [...links];
}

const IGNORE = /^(?:head|script|style|template|noscript|svg|nav|footer|aside|form)$/u;
const BREAK = /^(?:p|br|div|section|li|h[1-6]|tr|td|blockquote)$/u;

/** Parse as inert text. Prefer the article over surrounding page chrome, not a preview or metadata. */
function articleText(html: string): string {
  const text: string[] = [];
  let hidden = 0;
  let depth = 0;
  let priority = 0;
  let root = 0;
  new Parser({
    onopentag(tag, attrs) {
      depth++;
      if (hidden) return;
      if (IGNORE.test(tag) || Object.hasOwn(attrs, 'hidden') || attrs['aria-hidden'] === 'true') {
        hidden = depth;
        return;
      }
      const rank = tag === 'article' ? 2 : tag === 'main' ? 1 : 0;
      if (rank > priority) {
        text.length = 0;
        priority = rank;
        root = depth;
      }
      if (BREAK.test(tag)) text.push(' ');
    },
    ontext(chunk) {
      if (!hidden && root) text.push(chunk);
    },
    onclosetag(tag) {
      if (depth === hidden) hidden = 0;
      if (depth === root) root = 0;
      if (BREAK.test(tag)) text.push(' ');
      depth--;
    },
  }).end(html);
  return text.join('').replace(/\s+/gu, ' ').trim();
}

type Recovery = { recovery: NonNullable<WebReadDiagnostic['recovery']>; status?: number; text?: string };

/** One anonymous GET with no redirects or ambient fetch fallback. Pin the validated DNS answer through TLS. */
export async function recoverArticle(url: URL, options: ReviewServiceOptions, signal: AbortSignal): Promise<Recovery> {
  const deadline = AbortSignal.any([signal, AbortSignal.timeout(POLICY.timeoutMs)]);
  try {
    const network = options.hostNetwork?.();
    if (!network?.resolveDns || !network.pinnedFetch) return { recovery: 'unsupported' };
    const addresses = await network.resolveDns(url.hostname, deadline);
    deadline.throwIfAborted();
    if (
      !addresses.length ||
      !addresses.every(({ address, family }) =>
        family === 4 ? new Address4(address).isGlobal() : new Address6(address).isGlobal(),
      )
    )
      return { recovery: 'refused' };
    const pinned = addresses.find(({ family }) => family === 4) ?? addresses[0]!;
    const pinnedFetch = network.pinnedFetch.bind(network);
    const read = guardedFetch({
      ...POLICY,
      fetch: (_request, init) => pinnedFetch(url.href, pinned, init?.signal ?? deadline),
    });
    const response = await read(url, { signal: deadline });
    const { status } = response;
    const type = response.headers.get('content-type')?.split(';')[0]?.trim().toLowerCase();
    if (status !== 200 || (type !== 'text/html' && type !== 'text/plain' && type !== 'text/markdown')) {
      await response.body?.cancel();
      return { recovery: status === 200 ? 'unreadable' : 'http_error', status };
    }
    const body = await response.text();
    deadline.throwIfAborted();
    const text = type === 'text/html' ? articleText(body) : body.trim();
    return text ? { recovery: 'read', status, text } : { recovery: 'unreadable', status };
  } catch (error) {
    signal.throwIfAborted();
    if (deadline.aborted) return { recovery: 'timeout' };
    return { recovery: error instanceof OutboundRefusedError ? 'refused' : 'network_error' };
  }
}
