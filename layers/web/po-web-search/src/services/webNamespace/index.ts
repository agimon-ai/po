import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';
import { Check, Errors } from 'typebox/value';

import { WebRunParamsSchema, type WebRunParams } from '../../schemas/webRun';
import { runWebSearch } from '../webRunTool';
import type { WebNamespaceOptions } from './type';

const DECLARATIONS = `interface SearchQuery {
  q: string;
  /** Only results from the last N days. */
  recency?: number;
  /** Restrict to these domains. */
  domains?: string[];
}

interface WebOptions {
  /** Default 'short'. A search with more than 3 queries needs 'medium' or 'long'. */
  responseLength?: 'short' | 'medium' | 'long';
}

interface WebResult {
  /**
   * What the search returned. Reference ids in it, such as turn0search0, feed open, click, find and
   * screenshot. Cite sources as Markdown links and never show a reference id to the user.
   */
  text: string;
  sources: { url: string; title?: string }[];
}

declare const web: {
  /** At most 4 queries. */
  search(queries: SearchQuery[], options?: WebOptions): Promise<WebResult>;
  /** At most 4 queries. */
  images(queries: SearchQuery[], options?: WebOptions): Promise<WebResult>;
  /** ref_id is a reference id or a URL. lineno positions the page. */
  open(pages: { ref_id: string; lineno?: number }[], options?: WebOptions): Promise<WebResult>;
  /** ref_id is an opened page; id is a numbered link on it. */
  click(links: { ref_id: string; id: number }[], options?: WebOptions): Promise<WebResult>;
  find(finds: { ref_id: string; pattern: string }[], options?: WebOptions): Promise<WebResult>;
  /** PDF pages only; pageno is zero-indexed. */
  screenshot(pages: { ref_id: string; pageno: number }[], options?: WebOptions): Promise<WebResult>;
  /** market is an ISO 3166-1 alpha-3 country code, "OTC", or "" for crypto. */
  finance(
    items: { ticker: string; type: 'equity' | 'fund' | 'crypto' | 'index'; market?: string }[],
    options?: WebOptions,
  ): Promise<WebResult>;
  /** location is "Country, Area, City"; start is YYYY-MM-DD, default today; duration is days, default 7. */
  weather(items: { location: string; start?: string; duration?: number }[], options?: WebOptions): Promise<WebResult>;
  /** team is a 3 or 4 letter broadcast alias such as GSW; dates are YYYY-MM-DD. */
  sports(
    items: {
      fn: 'schedule' | 'standings';
      league: 'nba' | 'wnba' | 'nfl' | 'nhl' | 'mlb' | 'epl' | 'ncaamb' | 'ncaawb' | 'ipl';
      team?: string;
      opponent?: string;
      date_from?: string;
      date_to?: string;
      num_games?: number;
      locale?: string;
    }[],
    options?: WebOptions,
  ): Promise<WebResult>;
  /** utc_offset looks like "+03:00". */
  time(items: { utc_offset: string }[], options?: WebOptions): Promise<WebResult>;
  /**
   * Several commands in one request, keyed by command name: search_query, image_query, open, click,
   * find, screenshot, finance, weather, sports, time. Each value is the list its method above takes.
   */
  run(commands: Record<string, unknown[]>, options?: WebOptions): Promise<WebResult>;
};`;

const COMMANDS = {
  search: 'search_query',
  images: 'image_query',
  open: 'open',
  click: 'click',
  find: 'find',
  screenshot: 'screenshot',
  finance: 'finance',
  weather: 'weather',
  sports: 'sports',
  time: 'time',
} as const;

// Only the guarded search provider resolves names and follows redirects. Never fetch from the host.
function publicDomain(host: string): boolean {
  return (
    /^(?:[a-z0-9-]+[.])+[a-z]{2,}$/i.test(host) && !/[.](?:localhost|local|internal|lan|home|arpa|onion)$/i.test(host)
  );
}

function publicPage(ref: string): boolean {
  if (!/^https?:[/][/]/i.test(ref) || /[\\\s]/.test(ref) || !URL.canParse(ref)) return false;
  const url = new URL(ref);
  return (
    (url.protocol === 'https:' || url.protocol === 'http:') &&
    !url.username &&
    !url.password &&
    !url.port &&
    publicDomain(url.hostname)
  );
}

/** Internet search for code mode: one method per `web_run` command, over the same host capability. */
export function createWebNamespace(options: WebNamespaceOptions): PoCodemodeNamespace {
  return {
    name: 'web',
    guide: 'codemode-how-to-web-search',
    summary:
      'Search the internet: web.search, images, open, click, find, screenshot, finance, weather, sports, time, and run for several commands at once. Each resolves to { text, sources }.',
    portable: true,
    access: {
      childScope: 'session-only',
      effect: 'read',
      members: {
        search: { effect: 'read', forkReadonly: true },
        open: { effect: 'read', forkReadonly: true },
      },
    },
    declarations: DECLARATIONS,
    bind(run) {
      if (run.sessionId !== options.sessionId) throw new Error('Web namespace belongs to another session.');
      const fork = run.caller === 'fork-readonly';
      if (!fork && run.caller !== undefined && run.caller !== 'main') return Object.create(null);
      let disposed = false;
      run.onDispose(() => {
        disposed = true;
      });
      const assertAvailable = (): void => {
        run.signal.throwIfAborted();
        if (disposed) throw new Error('Web namespace run is disposed.');
        options.assertAvailable();
      };
      const call = async (method: string, commands: Record<string, unknown>, settings: unknown) => {
        assertAvailable();
        const responseLength =
          typeof settings === 'object' && settings !== null
            ? (settings as { responseLength?: unknown }).responseLength
            : undefined;
        const params = { ...commands, ...(responseLength === undefined ? {} : { response_length: responseLength }) };
        if (!Check(WebRunParamsSchema, params)) {
          const [first] = Errors(WebRunParamsSchema, params);
          throw new TypeError(
            `Invalid web arguments${first ? `: ${first.instancePath || '/'} ${first.message}` : ''}.`,
          );
        }
        if (fork) {
          const { open, search_query } = params as WebRunParams;
          if (
            open?.some(({ ref_id }) => !publicPage(ref_id)) ||
            search_query?.some(({ domains }) => domains && !domains.every(publicDomain))
          ) {
            throw new TypeError('Web research requires public domains and public HTTP(S) page URLs.');
          }
        }
        const started = Date.now();
        // The `web_run` tool's card draws the call, from the same args and result the tool would have had.
        const recorded = (outcome: { ok: true; text: string; details: object } | { ok: false; error: string }) =>
          run.record?.({
            name: `web.${method}`,
            tool: 'web_run',
            args: params,
            ms: Date.now() - started,
            ...(outcome.ok
              ? { ok: true, result: { content: [{ type: 'text', text: outcome.text }], details: outcome.details } }
              : { ok: false, error: outcome.error }),
          });
        let result;
        try {
          result = await runWebSearch(
            options.context,
            params as WebRunParams,
            run.signal,
            options.webSearch,
            options.runEffect,
            fork ? 'commands-only' : 'session',
          );
          assertAvailable();
        } catch (error) {
          recorded({ ok: false, error: error instanceof Error ? error.message : String(error) });
          throw error instanceof Error ? error : new Error(String(error), { cause: error });
        }
        recorded({ ok: true, ...result });
        return { text: result.text, sources: result.details.sources };
      };
      const members: Record<string, unknown> = Object.create(null);
      for (const [method, command] of Object.entries(COMMANDS)) {
        if (fork && method !== 'search' && method !== 'open') continue;
        members[method] = (items: unknown, settings?: unknown) => call(method, { [command]: items }, settings);
      }
      if (fork) return members;
      members.run = (commands: unknown, settings?: unknown) =>
        call(
          'run',
          typeof commands === 'object' && commands !== null ? (commands as Record<string, unknown>) : {},
          settings,
        );
      return members;
    },
  };
}
