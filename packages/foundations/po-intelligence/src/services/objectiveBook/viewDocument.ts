import type { ObjectiveViewData } from './views';

/** The page may run its own scripts and use inline media. It reaches no network, file, form or other frame. */
const PAGE_POLICY = [
  "default-src 'none'",
  "script-src 'unsafe-inline'",
  "style-src 'unsafe-inline'",
  'img-src data: blob:',
  'font-src data:',
  'media-src data: blob:',
  "connect-src 'none'",
  "worker-src 'none'",
  "object-src 'none'",
  "base-uri 'none'",
  "form-action 'none'",
  "webrtc 'block'",
];
const policy = (frames: string) => [...PAGE_POLICY, 'frame-src ' + frames].join('; ');

const attribute = (value: string): string =>
  value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;');

/** JSON that cannot close the script it sits in. */
const literal = (value: unknown): string =>
  JSON.stringify(value).replaceAll('<', '\\u003c').replaceAll('\u2028', '\\u2028').replaceAll('\u2029', '\\u2029');

/**
 * The page alone, for a client that already draws untrusted HTML in a locked frame of its own, as the phone does.
 * That client must stop the page from navigating away.
 */
export function viewPage(view: { readonly html: string }, data: ObjectiveViewData, theme: 'light' | 'dark'): string {
  return (
    '<!doctype html><meta charset="utf-8">' +
    '<meta http-equiv="Content-Security-Policy" content="' +
    attribute(policy("'none'")) +
    '"><meta name="viewport" content="width=device-width,initial-scale=1"><meta name="color-scheme" content="' +
    theme +
    '"><script>window.po=' +
    literal({ ...data, theme }) +
    '</script>' +
    view.html
  );
}

/**
 * The document a client puts in a sandboxed frame. The outer page runs no code. Its frame policy stops the inner page
 * from navigating away, which would otherwise carry numbers out in an address.
 */
export function viewDocument(
  view: { readonly title: string; readonly html: string },
  data: ObjectiveViewData,
  theme: 'light' | 'dark',
): string {
  return (
    '<!doctype html><html style="color-scheme:' +
    theme +
    '"><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="' +
    attribute(policy('about:')) +
    '"><meta name="viewport" content="width=device-width,initial-scale=1">' +
    '<style>html,body{margin:0;height:100%;overflow:hidden}iframe{width:100%;height:100%;border:0;display:block}</style>' +
    '<iframe sandbox="allow-scripts" title="' +
    attribute(view.title) +
    '" srcdoc="' +
    attribute(viewPage(view, data, theme)) +
    '"></iframe></html>'
  );
}
