import { HTML_INSPECT_LIMITS, HTML_INSPECT_PREFIX, withHtmlInspectBridge } from '@agimon-ai/po-core/web';

const MAX_HTML_CHARACTERS = 4 * 1024 * 1024;
export const MAX_MEDIA_BYTES = 5 * 1024 * 1024;
const RESOURCE_POLICY =
  "default-src 'none'; base-uri 'none'; connect-src 'none'; font-src data:; form-action 'none'; frame-src 'none'; img-src data: blob:; media-src data: blob:; object-src 'none'; style-src 'unsafe-inline'";

function attribute(value: string): string {
  return value.replaceAll('&', '&amp;').replaceAll('"', '&quot;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

const INSPECT_NONCE = /^[A-Za-z0-9_-]{32,128}$/u;

/**
 * Runs in the outer bridge document only. It forwards inspect replies from the sandboxed child,
 * tagged with the per-mount nonce the child cannot read, and posts host requests down to it.
 * Only replies to a request still in flight cross the native bridge, so scroll `view` updates and
 * page spam never reach the native JS thread.
 */
function inspectRelay(nonce: string): string {
  return `<script>(() => {
  const nonce = ${JSON.stringify(nonce)};
  const limit = ${HTML_INSPECT_LIMITS.messageChars};
  const inspected = ${JSON.stringify(`${HTML_INSPECT_PREFIX}inspected`)};
  const pending = new Set();
  const frame = () => document.querySelector('iframe');
  addEventListener('message', (event) => {
    const child = frame();
    if (!child || event.source !== child.contentWindow || !window.ReactNativeWebView) return;
    let payload;
    try { payload = typeof event.data === 'string' ? event.data : JSON.stringify(event.data); } catch { return; }
    if (typeof payload !== 'string' || payload.length > limit) return;
    let id;
    try { const data = JSON.parse(payload); if (data && data.type === inspected) id = data.id; } catch { return; }
    if (!pending.delete(id)) return;
    window.ReactNativeWebView.postMessage(JSON.stringify({ nonce, payload }));
  });
  Object.defineProperty(window, '__poInspect', {
    value: (message) => {
      const child = frame();
      if (!child || !child.contentWindow) return;
      if (message && typeof message.id === 'number') {
        if (pending.size >= 8) pending.clear();
        pending.add(message.id);
      }
      child.contentWindow.postMessage(message, '*');
    },
  });
})();</script>`;
}

/**
 * The untrusted document is an opaque sandboxed child, never the native bridge document.
 * `inspect` adds the page inspect bridge inside the child and a nonce-tagged relay outside it.
 */
export function isolatedContent(
  html: string,
  scripts: boolean,
  title: string,
  options?: { inspect?: { nonce: string } },
): string {
  if (html.length > MAX_HTML_CHARACTERS) throw new Error('Preview HTML exceeds the local content limit.');
  const inspect = scripts ? options?.inspect : undefined;
  if (inspect && !INSPECT_NONCE.test(inspect.nonce)) throw new Error('Invalid preview inspect nonce.');
  const policy = `${RESOURCE_POLICY}; script-src ${scripts ? "'unsafe-inline'" : "'none'"}`;
  // A fresh head precedes every caller byte, including scripts before the caller's head.
  const head = `<head><meta http-equiv="Content-Security-Policy" content="${policy}"></head>`;
  const content = inspect ? withHtmlInspectBridge(`${head}${html}`) : `${head}${html}`;
  return `<!doctype html><html><head><meta http-equiv="Content-Security-Policy" content="${policy.replace("frame-src 'none'", 'frame-src about:')}"><meta name="viewport" content="width=device-width, initial-scale=1"><style>html,body,iframe{margin:0;width:100%;height:100%;border:0}</style></head><body><iframe title="${attribute(title)}" sandbox="${scripts ? 'allow-scripts' : ''}" srcdoc="${attribute(content)}"></iframe>${inspect ? inspectRelay(inspect.nonce) : ''}</body></html>`;
}

/** The byte count a padded base64 string decodes to. */
export function mediaByteLength(data: string): number {
  return (data.length / 4) * 3 - (data.endsWith('==') ? 2 : data.endsWith('=') ? 1 : 0);
}

/** Accept bytes only, never a route or a URL that could inherit host authority. */
export function mediaDataUri(mimeType: string, data: string): string {
  if (!/^(image\/(png|jpeg|gif|webp)|audio\/(mpeg|mp4|wav|ogg)|video\/(mp4|webm|ogg)|application\/pdf)$/.test(mimeType))
    throw new Error('Unsupported preview media type.');
  if (
    data.length === 0 ||
    data.length > Math.ceil(MAX_MEDIA_BYTES / 3) * 4 ||
    !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(data)
  )
    throw new Error('Invalid or oversized preview media.');
  if (mediaByteLength(data) > MAX_MEDIA_BYTES) throw new Error('Preview media exceeds the local byte limit.');
  return `data:${mimeType};base64,${data}`;
}
