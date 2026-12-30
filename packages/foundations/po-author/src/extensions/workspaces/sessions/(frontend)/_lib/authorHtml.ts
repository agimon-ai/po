import {
  HTML_INSPECT_LIMITS,
  htmlInspectBridgeScript,
  htmlInspectRequest,
  parseHtmlInspectMessage,
  type HtmlInspectInspection,
  type HtmlInspectReply,
  type HtmlInspectRequestRect,
  type HtmlInspectView,
} from '@agimon-ai/po-core/web';
import { browserTransport } from '@agimon-ai/po-web-security/browser';

import { authorMarkdownImagePath, authorSessionFileUrl } from './authorFiles';

// ponytail: assets are inlined as data URLs because the sandboxed page cannot perform the
// sealed session exchange. Per-asset and total caps bound memory; srcset and inline
// style attributes are not rewritten. Upgrade path: a sealed asset proxy the frame can reach.
export const AUTHOR_HTML_ASSET_MAX_BYTES = 8 * 1024 * 1024;
export const AUTHOR_HTML_TOTAL_ASSET_MAX_BYTES = 24 * 1024 * 1024;
export const AUTHOR_HTML_CAPTURE_MAX_CHARS = HTML_INSPECT_LIMITS.imageChars;

const ABSOLUTE_URL = /^(?:[a-z][a-z\d+.-]*:|\/\/|#)/iu;
const CSS_URL = /url\(\s*(['"]?)([^'")]+)\1\s*\)/gu;

/** The view the sandboxed page reports: its own scroll and size, in CSS pixels. */
export type AuthorHtmlView = HtmlInspectView;
export type AuthorHtmlInspection = HtmlInspectInspection;
export type AuthorHtmlMessage = HtmlInspectReply;

/** The page is untrusted: the shared parser checks and bounds every field. */
export function parseAuthorHtmlMessage(value: unknown): AuthorHtmlMessage | undefined {
  return parseHtmlInspectMessage(value);
}

export function authorHtmlInspectRequest(id: number, rect: HtmlInspectRequestRect) {
  return htmlInspectRequest(id, rect);
}

export function authorHtmlImageBlob(dataUrl: string): Blob {
  const binary = atob(dataUrl.slice(dataUrl.indexOf(',') + 1));
  return new Blob([Uint8Array.from(binary, (character) => character.charCodeAt(0))], { type: 'image/png' });
}

/** A page-relative URL as a session file path from the document's folder; absolute, fragment and data URLs stay as written. */
export function authorHtmlAssetPath(documentPath: string, url: string): string | undefined {
  const trimmed = url.trim();
  if (trimmed === '' || ABSOLUTE_URL.test(trimmed)) return undefined;
  const local = trimmed.split(/[?#]/u)[0]!;
  if (local === '') return undefined;
  try {
    return authorMarkdownImagePath(documentPath, decodeURIComponent(local));
  } catch {
    return undefined;
  }
}

export async function authorHtmlDataUrl(blob: Blob): Promise<string> {
  const bytes = new Uint8Array(await blob.arrayBuffer());
  let binary = '';
  for (let offset = 0; offset < bytes.length; offset += 0x8000) {
    binary += String.fromCharCode(...bytes.subarray(offset, offset + 0x8000));
  }
  return `data:${blob.type || 'application/octet-stream'};base64,${btoa(binary)}`;
}

/** Loads page assets once each, within the byte caps, and records the ones that could not be loaded. */
export function createAuthorHtmlAssets(sessionId: string, signal: AbortSignal) {
  const cache = new Map<string, Promise<Blob | undefined>>();
  const missing: string[] = [];
  let total = 0;
  const load = (path: string): Promise<Blob | undefined> => {
    let pending = cache.get(path);
    if (pending === undefined) {
      // One unreachable asset must not take the page down, including a URL that cannot be built.
      pending = Promise.resolve()
        .then(() => browserTransport.fetch(authorSessionFileUrl(sessionId, path), { signal, cache: 'no-store' }))
        .then(async (response) => {
          if (!response.ok) return undefined;
          const blob = await response.blob();
          if (blob.size > AUTHOR_HTML_ASSET_MAX_BYTES || total + blob.size > AUTHOR_HTML_TOTAL_ASSET_MAX_BYTES) {
            return undefined;
          }
          total += blob.size;
          return blob;
        })
        .catch(() => {
          signal.throwIfAborted();
          return undefined;
        });
      cache.set(path, pending);
    }
    return pending.then((blob) => {
      if (blob === undefined && !missing.includes(path)) missing.push(path);
      return blob;
    });
  };
  /** CSS `url()` references resolve from the stylesheet's own path. */
  const inlineCss = async (css: string, basePath: string): Promise<string> => {
    const replacements = await Promise.all(
      [...css.matchAll(CSS_URL)].map(async (match) => {
        const path = authorHtmlAssetPath(basePath, match[2]!);
        const blob = path === undefined ? undefined : await load(path);
        return [match[0], blob === undefined ? undefined : `url("${await authorHtmlDataUrl(blob)}")`] as const;
      }),
    );
    return replacements.reduce(
      (result, [original, replacement]) => (replacement === undefined ? result : result.replace(original, replacement)),
      css,
    );
  };
  return { load, inlineCss, missing: missing as readonly string[] };
}

/**
 * The page as the sandboxed frame renders it: relative assets resolved from the
 * document's folder and inlined, plus the inspection bridge. Missing assets stay broken.
 */
export async function buildAuthorHtmlSource(
  sessionId: string,
  documentPath: string,
  html: string,
  signal: AbortSignal,
): Promise<{ html: string; missing: readonly string[] }> {
  const parsed = new DOMParser().parseFromString(html, 'text/html');
  const { load, inlineCss, missing } = createAuthorHtmlAssets(sessionId, signal);
  const tasks: Promise<void>[] = [];
  for (const element of parsed.querySelectorAll<HTMLElement>(
    'img[src], source[src], video[src], audio[src], track[src], video[poster], input[src], image[href]',
  )) {
    for (const attribute of ['src', 'poster', 'href']) {
      const value = element.getAttribute(attribute);
      const path = value === null ? undefined : authorHtmlAssetPath(documentPath, value);
      if (path === undefined) continue;
      tasks.push(
        load(path).then(async (blob) => {
          if (blob !== undefined) element.setAttribute(attribute, await authorHtmlDataUrl(blob));
        }),
      );
    }
  }
  for (const link of parsed.querySelectorAll<HTMLLinkElement>('link[href]')) {
    const path = authorHtmlAssetPath(documentPath, link.getAttribute('href') ?? '');
    if (path === undefined) continue;
    const stylesheet = link.relList.contains('stylesheet');
    tasks.push(
      load(path).then(async (blob) => {
        if (blob === undefined) return;
        if (!stylesheet) {
          link.setAttribute('href', await authorHtmlDataUrl(blob));
          return;
        }
        const style = parsed.createElement('style');
        style.textContent = await inlineCss(await blob.text(), path);
        link.replaceWith(style);
      }),
    );
  }
  for (const script of parsed.querySelectorAll<HTMLScriptElement>('script[src]')) {
    const path = authorHtmlAssetPath(documentPath, script.getAttribute('src') ?? '');
    if (path === undefined) continue;
    tasks.push(
      load(path).then(async (blob) => {
        if (blob === undefined) return;
        script.removeAttribute('src');
        script.textContent = await blob.text();
      }),
    );
  }
  for (const style of parsed.querySelectorAll('style')) {
    tasks.push(
      inlineCss(style.textContent ?? '', documentPath).then((css) => {
        style.textContent = css;
      }),
    );
  }
  await Promise.all(tasks);
  signal.throwIfAborted();
  const bridge = parsed.createElement('script');
  bridge.textContent = htmlInspectBridgeScript();
  parsed.head.prepend(bridge);
  const doctype = parsed.doctype === null ? '' : `<!doctype ${parsed.doctype.name}>`;
  return { html: `${doctype}${parsed.documentElement.outerHTML}`, missing };
}
