import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { Effect } from 'effect';

import type { PageNamespaceOptions } from './type';

const MAX_URL_CHARS = 2048;
const DECLARATIONS = `interface RenderedPage {
  /** Final URL after redirects the host allowed. */
  url: string;
  status?: number;
  title: string;
}

declare const page: {
  /** Renders the page in a remote browser and returns its visible text, capped. */
  fetchPage(input: string | { url: string }): Promise<RenderedPage & { text: string; truncated: boolean }>;
  /** The rendered DOM as HTML plus its links, capped. */
  snapshot(input: string | { url: string }): Promise<RenderedPage & { html: string; links: { text: string; href: string }[]; truncated: boolean }>;
  /** Shows a PNG of the page to you in this exec result. Resolves to page info, not image data. */
  screenshot(input: string | { url: string; fullPage?: boolean }): Promise<RenderedPage & { shown: boolean; warning?: string }>;
};`;

function target(method: string, input: unknown): { url: string; fullPage?: boolean } {
  // A bare URL string is unambiguous; accept { url } too, since agents guess both.
  const value = typeof input === 'string' ? { url: input } : input;
  if (value === null || typeof value !== 'object' || Array.isArray(value))
    throw new TypeError(`page.${method} expects a URL string or { url }.`);
  const { url, fullPage } = value as Record<string, unknown>;
  if (typeof url !== 'string' || !url.trim() || url.length > MAX_URL_CHARS)
    throw new TypeError(`page.${method} url must be nonempty text of at most ${MAX_URL_CHARS} characters.`);
  if (fullPage !== undefined && typeof fullPage !== 'boolean')
    throw new TypeError(`page.${method} fullPage must be a boolean.`);
  return { url, ...(fullPage === undefined ? {} : { fullPage }) };
}

/** Rendered pages from the host's remote browser (`po/browser`). Portable: JSON in, JSON out. */
export function createPageNamespace(options: PageNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'page',
    access: { effect: 'read' },
    summary:
      "Render public web pages in the host's remote browser: page.fetchPage for text, page.snapshot for HTML and links, page.screenshot to see the page.",
    declarations: DECLARATIONS,
    portable: true,
    bind(run) {
      if (run.sessionId !== options.context.sessionId) throw new Error('Page namespace belongs to another session.');
      const disposal = new AbortController();
      const lifetime = AbortSignal.any([run.signal, disposal.signal]);
      run.onDispose(() => disposal.abort(new Error('Page namespace run is disposed.')));
      const render = <T>(load: () => Promise<T>) =>
        Effect.promise(() => {
          lifetime.throwIfAborted();
          return load();
        }).pipe(Effect.tap(() => Effect.sync(() => lifetime.throwIfAborted())));
      return {
        fetchPage: (input: unknown) =>
          options.run(render(() => options.browser.fetchPage(target('fetchPage', input).url, lifetime))),
        snapshot: (input: unknown) =>
          options.run(render(() => options.browser.snapshot(target('snapshot', input).url, lifetime))),
        screenshot: (input: unknown) =>
          options.run(
            Effect.gen(function* () {
              lifetime.throwIfAborted();
              const request = target('screenshot', input);
              if (!run.emitImage)
                throw new Error('page.screenshot needs a host that shows images; use page.fetchPage or page.snapshot.');
              const { data, mimeType, ...page } = yield* render(() => options.browser.screenshot(request, lifetime));
              const shown = run.emitImage({ data, mimeType });
              return shown.emitted ? { ...page, shown: true } : { ...page, shown: false, warning: shown.warning };
            }),
          ),
      };
    },
  };
}
