import { TooltipProvider } from '@agimon-ai/po-web-components';
import { bindBrowserTransport } from '@agimon-ai/po-web-security/browser';
import type { ReactNode } from 'react';

/** Only imported by stories. Unknown requests fail closed instead of reaching a real hub. */
export function mockStoryRequests(responses: Readonly<Record<string, unknown>> = {}): void {
  const request = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input, 'https://story.invalid');
    const method = init?.method?.toUpperCase() ?? 'GET';
    const key = `${method} ${url.pathname}${url.search}`;
    const body = responses[key] ?? responses[`${method} ${url.pathname}`];
    if (body instanceof Response) return body.clone();
    return body === undefined
      ? Response.json({ error: `No story response for ${key}.` }, { status: 503 })
      : Response.json(body);
  };
  bindBrowserTransport({ active: () => false, fetch: request });
}

mockStoryRequests();

/** The dashboard's story frame without its router: nothing here navigates. */
export function StoryFrame({
  children,
  className = 'mx-auto min-h-screen max-w-3xl bg-po-bg p-6',
}: {
  children: ReactNode;
  className?: string;
}) {
  return (
    <TooltipProvider>
      <div className={className}>{children}</div>
    </TooltipProvider>
  );
}
