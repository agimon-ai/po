/**
 * Host-neutral inspect protocol for sandboxed HTML frames: the bridge script that runs inside
 * the opaque-origin page, the request a host posts to it, and the bounded parser for replies.
 * Zero DOM on the host side. Page output is untrusted evidence, never mutation authority.
 */

/** Wire prefix on every bridge message. Kept stable so existing Author frames keep working. */
export const HTML_INSPECT_PREFIX = 'po-author-html:';

export const HTML_INSPECT_LIMITS = {
  /** Selector characters kept from the page. */
  selectorChars: 512,
  /** Path segments the bridge walks when naming an element. */
  selectorSegments: 6,
  tagChars: 64,
  quoteChars: 600,
  /** PNG data URL characters (4 MiB). */
  imageChars: 4 * 1024 * 1024,
  /** A serialized message without an image (64 KiB), the cap for string relays such as a native WebView. */
  messageChars: 64 * 1024,
} as const;

/** The view the sandboxed page reports: its own scroll and size, in CSS pixels. */
export interface HtmlInspectView {
  scrollX: number;
  scrollY: number;
  width: number;
  height: number;
}

/** The rendered element under a mark. Evidence for the agent, never authority. */
export interface HtmlInspectElement {
  selector: string;
  tag: string;
}

export interface HtmlInspectRequestRect {
  x: number;
  y: number;
  width: number;
  height: number;
}

export interface HtmlInspectInspection {
  id: number;
  view: HtmlInspectView;
  element?: HtmlInspectElement;
  /** The picked element's box in the frame's viewport, CSS pixels. */
  box?: HtmlInspectRequestRect;
  quote?: string;
  image?: string;
}

export type HtmlInspectReply = ({ type: 'view' } & HtmlInspectView) | ({ type: 'inspected' } & HtmlInspectInspection);

/**
 * Runs inside the sandboxed page. It reports scroll, names the element under a mark, and
 * best-effort renders the visible frame (SVG foreignObject) for capture evidence. The clone
 * carries the live CSSOM rules and freezes running CSS animations at their current frame;
 * the live document is never mutated. It answers only its parent and never reads parent state.
 */
const BRIDGE_SOURCE = `(() => {
  const prefix = ${JSON.stringify(HTML_INSPECT_PREFIX)};
  const limits = ${JSON.stringify(HTML_INSPECT_LIMITS)};
  const post = (message) => parent.postMessage(message, '*');
  const view = () => ({ scrollX, scrollY, width: innerWidth, height: innerHeight });
  const report = () => post({ type: prefix + 'view', ...view() });
  addEventListener('scroll', report, { passive: true, capture: true });
  addEventListener('resize', report);
  addEventListener('load', report);
  const selector = (element) => {
    const parts = [];
    for (let node = element; node && node.nodeType === 1 && parts.length < limits.selectorSegments; node = node.parentElement) {
      const tag = node.tagName.toLowerCase();
      if (node.id) { parts.unshift(tag + '#' + CSS.escape(node.id)); break; }
      const siblings = node.parentElement ? [...node.parentElement.children].filter((child) => child.tagName === node.tagName) : [];
      parts.unshift(siblings.length > 1 ? tag + ':nth-of-type(' + (siblings.indexOf(node) + 1) + ')' : tag);
      if (tag === 'body') break;
    }
    return parts.join(' > ').slice(0, limits.selectorChars);
  };
  // A region names the element it best covers (intersection over union) among the center element
  // and its ancestors, so a box drawn loosely around a button still names the button.
  const pick = (rect) => {
    const element = document.elementFromPoint(rect.x + rect.width / 2, rect.y + rect.height / 2);
    if (!(rect.width > 0 && rect.height > 0)) return element;
    const area = rect.width * rect.height;
    let best = element;
    let score = -1;
    for (let node = element; node && node.nodeType === 1; node = node.parentElement) {
      const box = node.getBoundingClientRect();
      const w = Math.min(box.right, rect.x + rect.width) - Math.max(box.left, rect.x);
      const h = Math.min(box.bottom, rect.y + rect.height) - Math.max(box.top, rect.y);
      const overlap = w > 0 && h > 0 ? w * h : 0;
      const union = area + box.width * box.height - overlap;
      const iou = union > 0 ? overlap / union : 0;
      if (iou > score) { best = node; score = iou; }
      if (node === document.body) break;
    }
    return best;
  };
  const inlineStyles = (root, clone) => {
    const live = [...root.querySelectorAll('style, link')];
    const copies = [...clone.querySelectorAll('style, link')];
    live.forEach((node, index) => {
      const copy = copies[index];
      let rules;
      try { rules = node.sheet ? [...node.sheet.cssRules].map((rule) => rule.cssText).join('\\n') : undefined; } catch {}
      if (!copy || rules === undefined) return;
      const style = document.createElement('style');
      style.textContent = rules;
      copy.replaceWith(style);
    });
  };
  const freezeAnimations = (root, clone) => {
    if (typeof document.getAnimations !== 'function') return;
    const live = [root, ...root.querySelectorAll('*')];
    const copies = [clone, ...clone.querySelectorAll('*')];
    const byTarget = new Map();
    for (const animation of document.getAnimations()) {
      const effect = animation.effect;
      const target = effect && effect.target;
      if (!animation.animationName || !target || effect.pseudoElement || typeof animation.currentTime !== 'number') continue;
      const list = byTarget.get(target) || [];
      list.push(animation);
      byTarget.set(target, list);
    }
    for (const [target, animations] of byTarget) {
      const copy = copies[live.indexOf(target)];
      if (!copy || !copy.style) continue;
      const names = getComputedStyle(target).animationName.split(',').map((name) => name.trim());
      const delays = names.map((name) => {
        const animation = animations.find((candidate) => candidate.animationName === name);
        if (!animation) return '0ms';
        const delay = Number(animation.effect.getTiming().delay) || 0;
        return (delay - animation.currentTime) + 'ms';
      });
      copy.style.setProperty('animation-delay', delays.join(', '), 'important');
      copy.style.setProperty('animation-play-state', 'paused', 'important');
    }
  };
  const capture = async () => {
    const width = innerWidth;
    const height = innerHeight;
    const root = document.documentElement;
    const clone = root.cloneNode(true);
    try { freezeAnimations(root, clone); } catch {}
    try { inlineStyles(root, clone); } catch {}
    clone.querySelectorAll('script').forEach((script) => script.remove());
    const markup = new XMLSerializer().serializeToString(clone);
    const svg = '<svg xmlns="http://www.w3.org/2000/svg" width="' + width + '" height="' + height + '">' +
      '<foreignObject x="' + -scrollX + '" y="' + -scrollY + '" width="' + Math.max(width, root.scrollWidth) + '" height="' + Math.max(height, root.scrollHeight) + '">' +
      markup + '</foreignObject></svg>';
    const image = new Image();
    image.src = 'data:image/svg+xml;charset=utf-8,' + encodeURIComponent(svg);
    await image.decode();
    const scale = Math.min(1, 1600 / Math.max(width, height));
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(width * scale));
    canvas.height = Math.max(1, Math.round(height * scale));
    const context = canvas.getContext('2d');
    context.fillStyle = getComputedStyle(document.body).backgroundColor || '#ffffff';
    context.fillRect(0, 0, canvas.width, canvas.height);
    context.drawImage(image, 0, 0, canvas.width, canvas.height);
    const url = canvas.toDataURL('image/png');
    return url.length <= limits.imageChars ? url : undefined;
  };
  const finite = (value) => typeof value === 'number' && Number.isFinite(value);
  addEventListener('message', async (event) => {
    const data = event.data;
    if (event.source !== parent || !data || data.type !== prefix + 'inspect') return;
    const rect = data.rect;
    if (!finite(data.id) || !rect || !finite(rect.x) || !finite(rect.y) || !finite(rect.width) || !finite(rect.height)) return;
    const element = pick(rect);
    let image;
    if (data.captureImage !== false) {
      try { image = await capture(); } catch {}
    }
    const quote = element ? (element.innerText || element.textContent || '').replace(/\\s+/g, ' ').trim().slice(0, limits.quoteChars) : undefined;
    const bounds = element ? element.getBoundingClientRect() : undefined;
    post({
      type: prefix + 'inspected',
      id: data.id,
      view: view(),
      element: element ? { selector: selector(element), tag: element.tagName.toLowerCase().slice(0, limits.tagChars) } : undefined,
      box: bounds ? { x: bounds.left, y: bounds.top, width: bounds.width, height: bounds.height } : undefined,
      quote,
      image,
    });
  });
})();`;

/** The bridge source to place in a `<script>` inside the sandboxed page. */
export function htmlInspectBridgeScript(): string {
  return BRIDGE_SOURCE;
}

const CSP_META = /<meta\b[^>]*http-equiv\s*=\s*(["']?)content-security-policy\1[^>]*>/iu;
const HEAD_OPEN = /<head\b[^>]*>/iu;
const DOCTYPE = /^\s*<!doctype\b[^>]*>/iu;

/** The page with the bridge `<script>` placed right after its CSP `<meta>`, else its `<head>`, else its doctype. */
export function withHtmlInspectBridge(html: string): string {
  const script = `<script>${BRIDGE_SOURCE}</script>`;
  const anchor = CSP_META.exec(html) ?? HEAD_OPEN.exec(html) ?? DOCTYPE.exec(html);
  if (anchor === null) return `${script}${html}`;
  const end = anchor.index + anchor[0].length;
  return `${html.slice(0, end)}${script}${html.slice(end)}`;
}

export function htmlInspectRequest(id: number, rect: HtmlInspectRequestRect, options?: { captureImage?: boolean }) {
  return {
    type: `${HTML_INSPECT_PREFIX}inspect`,
    id,
    rect,
    ...(options?.captureImage === undefined ? {} : { captureImage: options.captureImage }),
  };
}

function finite(value: unknown): value is number {
  return typeof value === 'number' && Number.isFinite(value);
}

function record(value: unknown): Record<string, unknown> | undefined {
  return typeof value === 'object' && value !== null ? (value as Record<string, unknown>) : undefined;
}

function parseView(value: unknown): HtmlInspectView | undefined {
  const data = record(value);
  if (data === undefined) return undefined;
  const { scrollX, scrollY, width, height } = data;
  if (!finite(scrollX) || !finite(scrollY) || !finite(width) || !finite(height) || width <= 0 || height <= 0) {
    return undefined;
  }
  return { scrollX, scrollY, width, height };
}

/** Page text lands in agent packets, so control characters (newlines included) become one space. */
function plain(value: string, limit: number): string {
  // oxlint-disable-next-line no-control-regex -- Matching control characters is the whole job.
  return value.replace(/[\u0000-\u001f\u007f]+/gu, ' ').slice(0, limit);
}

function parseElement(value: unknown): HtmlInspectElement | undefined {
  const data = record(value);
  if (data === undefined || typeof data.selector !== 'string' || typeof data.tag !== 'string') return undefined;
  return {
    selector: plain(data.selector, HTML_INSPECT_LIMITS.selectorChars),
    tag: plain(data.tag, HTML_INSPECT_LIMITS.tagChars),
  };
}

/** A page-reported box, kept only when finite, non-negative in size, and within a sane range. */
function parseBox(value: unknown): HtmlInspectRequestRect | undefined {
  const data = record(value);
  if (data === undefined) return undefined;
  const { x, y, width, height } = data;
  const sane = (n: unknown): n is number => finite(n) && Math.abs(n) <= 1_000_000;
  if (!sane(x) || !sane(y) || !sane(width) || !sane(height) || width < 0 || height < 0) return undefined;
  return { x, y, width, height };
}

const PNG_DATA_URL = /^data:image\/png;base64,[A-Za-z\d+/]+=*$/u;

/**
 * The page is untrusted: its own scripts can post too, so every field is checked and bounded.
 * A string (a native relay payload) is parsed as JSON within the message cap. `allowImage: false`
 * drops any page-supplied image; `id` rejects inspection replies for another request.
 */
export function parseHtmlInspectMessage(
  raw: unknown,
  options?: { allowImage?: boolean; id?: number },
): HtmlInspectReply | undefined {
  const allowImage = options?.allowImage ?? true;
  let value = raw;
  if (typeof raw === 'string') {
    const cap = HTML_INSPECT_LIMITS.messageChars + (allowImage ? HTML_INSPECT_LIMITS.imageChars : 0);
    if (raw.length > cap) return undefined;
    try {
      value = JSON.parse(raw);
    } catch {
      return undefined;
    }
  }
  const data = record(value);
  if (data === undefined) return undefined;
  if (data.type === `${HTML_INSPECT_PREFIX}view`) {
    const view = parseView(data);
    return view === undefined ? undefined : { type: 'view', ...view };
  }
  if (data.type !== `${HTML_INSPECT_PREFIX}inspected` || !finite(data.id)) return undefined;
  if (options?.id !== undefined && data.id !== options.id) return undefined;
  const view = parseView(data.view);
  if (view === undefined) return undefined;
  const element = parseElement(data.element);
  const box = parseBox(data.box);
  const quote =
    typeof data.quote === 'string' && data.quote !== '' ? plain(data.quote, HTML_INSPECT_LIMITS.quoteChars) : undefined;
  const image =
    allowImage &&
    typeof data.image === 'string' &&
    data.image.length <= HTML_INSPECT_LIMITS.imageChars &&
    PNG_DATA_URL.test(data.image)
      ? data.image
      : undefined;
  return {
    type: 'inspected',
    id: data.id,
    view,
    ...(element === undefined ? {} : { element }),
    ...(box === undefined ? {} : { box }),
    ...(quote === undefined ? {} : { quote }),
    ...(image === undefined ? {} : { image }),
  };
}
