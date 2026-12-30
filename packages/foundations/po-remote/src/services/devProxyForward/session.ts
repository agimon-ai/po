export interface PreviewOperation {
  name: string;
  port: number;
  method: 'GET' | 'HEAD';
  path: string;
}

/** Only a session loopback transport, never ambient fetch. No browser headers,
 * cookies, redirects or project scripts in the owner origin. */
export async function forwardSessionPreview(
  operation: Readonly<PreviewOperation>,
  transport: (operation: Readonly<PreviewOperation>) => Promise<Response>,
  live: () => boolean,
  revalidate: () => Promise<boolean>,
): Promise<Response> {
  if (!live()) return new Response(null, { status: 403 });
  const response = await transport(operation);
  if (!(await revalidate()) || !live() || response.redirected || response.status !== 200) {
    await response.body?.cancel();
    return new Response(null, { status: 403 });
  }
  return new Response(response.body, {
    headers: {
      'content-type': 'text/plain; charset=utf-8',
      'content-security-policy': "sandbox; default-src 'none'",
      'x-content-type-options': 'nosniff',
      'cache-control': 'no-store',
    },
  });
}
