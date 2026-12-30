import { describe, expect, it } from 'vitest';

import { OutboundRefusedError } from '../../../src/dataTypes/OutboundRefusedError';
import { guardedFetch, outboundHostRefusal, ownZone } from '../../../src/services/outboundHost';

const https = { protocols: ['https:'] as const, blockedHosts: ['cloud.test'] };

describe('outboundHostRefusal', () => {
  it('admits a public https host', () => {
    expect(outboundHostRefusal('https://mcp.example.com/mcp', https)).toBeUndefined();
  });
  it('refuses cloud metadata hosts', () => {
    expect(outboundHostRefusal('https://metadata.google.internal/', https)).toMatch(/metadata/u);
    expect(outboundHostRefusal('https://metadata.azure.com/', https)).toMatch(/metadata/u);
  });
  it('refuses IPv4, encoded IPv4 and IPv6 literals', () => {
    for (const url of ['https://169.254.169.254/', 'https://2130706433/', 'https://0x7f.1/', 'https://[::1]/'])
      expect(outboundHostRefusal(url, https), url).toMatch(/IP address/u);
  });
  it('refuses localhost, private suffixes, single labels and workers.dev', () => {
    expect(outboundHostRefusal('https://localhost/', https)).toBeDefined();
    expect(outboundHostRefusal('https://api.localhost./', https)).toMatch(/private/u);
    expect(outboundHostRefusal('https://printer.local/', https)).toMatch(/private/u);
    expect(outboundHostRefusal('https://other.workers.dev/', https)).toMatch(/private/u);
    expect(outboundHostRefusal('https://intranet/', https)).toMatch(/fully qualified/u);
  });
  it("refuses the service's own zone and its subdomains", () => {
    expect(outboundHostRefusal('https://cloud.test/', https)).toMatch(/own zone/u);
    expect(outboundHostRefusal('https://api.CLOUD.test/', https)).toMatch(/own zone/u);
    expect(ownZone('https://po.agimon.ai')).toBe('agimon.ai');
  });
  it('refuses http when only https is allowed, userinfo, and unparseable URLs', () => {
    expect(outboundHostRefusal('http://mcp.example.com/', https)).toMatch(/https/u);
    expect(outboundHostRefusal('http://mcp.example.com/', { protocols: ['http:', 'https:'] })).toBeUndefined();
    expect(outboundHostRefusal('https://u:p@mcp.example.com/', https)).toMatch(/credentials/u);
    expect(outboundHostRefusal('not a url', https)).toMatch(/valid URL/u);
  });
});

describe('guardedFetch', () => {
  const options = (inner: typeof fetch, maxBytes = 16) => ({ ...https, maxBytes, timeoutMs: 1_000, fetch: inner });

  it('refuses a disallowed destination before any request leaves', async () => {
    let called = false;
    const fetcher = guardedFetch(
      options(async () => {
        called = true;
        return new Response('x');
      }),
    );
    await expect(fetcher('https://169.254.169.254/latest')).rejects.toBeInstanceOf(OutboundRefusedError);
    expect(called).toBe(false);
  });
  it('asks for manual redirects and refuses a redirect response', async () => {
    let redirect: RequestInit['redirect'];
    const fetcher = guardedFetch(
      options(async (_input, init) => {
        redirect = init?.redirect;
        return new Response(null, { status: 302, headers: { location: 'https://169.254.169.254/' } });
      }),
    );
    await expect(fetcher('https://mcp.example.com/')).rejects.toThrow(/Redirects are refused/u);
    expect(redirect).toBe('manual');
  });
  it('refuses an oversize body by declared length and by streamed length', async () => {
    const declared = guardedFetch(options(async () => new Response('small', { headers: { 'content-length': '999' } })));
    await expect(declared('https://mcp.example.com/')).rejects.toThrow(/exceeds 16 bytes/u);
    const streamed = guardedFetch(options(async () => new Response('x'.repeat(64))));
    const response = await streamed('https://mcp.example.com/');
    await expect(response.text()).rejects.toThrow(/exceeds 16 bytes/u);
  });
  it('passes a small response through unchanged', async () => {
    const fetcher = guardedFetch(options(async () => new Response('ok', { status: 201 })));
    const response = await fetcher('https://mcp.example.com/');
    expect(response.status).toBe(201);
    expect(await response.text()).toBe('ok');
    const empty = await guardedFetch(options(async () => new Response(null, { status: 204 })))('https://a.example/');
    expect(empty.status).toBe(204);
  });
  it('aborts at the deadline', async () => {
    const fetcher = guardedFetch({
      ...https,
      maxBytes: 16,
      timeoutMs: 20,
      fetch: (_input, init) =>
        new Promise((_resolve, reject) =>
          init?.signal?.addEventListener('abort', () => reject(init.signal?.reason), { once: true }),
        ),
    });
    await expect(fetcher('https://mcp.example.com/')).rejects.toThrow();
  });
});
