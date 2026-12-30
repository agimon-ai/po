/**
 * Replay of one captured page request from inside its own page.
 *
 * This is not a general fetch: only a request the page itself made on the capture's origin can be replayed, and each
 * replay changes exactly one value of it: a number or text in its query, form body or JSON (also JSON carried in one
 * query or form value), or a number in its path. The value is replaced where it stands in the bytes the page sent, so
 * every other byte stays as it was whatever its formatting or encoding. The request template (headers and body) never
 * leaves the extension, and only names and types are listed, with numbers as the only values shown. Everything here is
 * pure so the policy can be tested without a browser.
 */

/** The observed page request plus this many replays make the twenty pages one capture may read. */
export const REPLAY_MAX_PAGES = 19;
export const REPLAY_TIMEOUT_MS = 20_000;
export const REPLAY_MAX_ANCHORS = 8;

const REPLAY_METHODS: ReadonlySet<string> = new Set(['GET', 'POST']);
const MAX_URL_CHARS = 32 * 1024;
const MAX_HEADER_CHARS = 8192;
const MAX_BODY_BYTES = 64 * 1024;
const MAX_FIELDS = 256;
const MAX_DEPTH = 8;
/** The longest text a replay may write into one value. */
const MAX_TEXT_CHARS = 2048;
const MAX_MIME_CHARS = 200;
const SLOT_PREFIX = '__poReplay_';
/** A cancel that finds no request yet leaves a marker for the request to meet; one nobody claims expires. */
const TOMBSTONE_MS = 60_000;
const OPERATION_NAME = /^[A-Za-z0-9_-]{1,64}$/u;
/** A canonical integer written as text: optional minus, no leading zero, small enough to stay exact. */
const INTEGER_TEXT = /^-?(?:0|[1-9]\d{0,15})$/u;
const JSON_SPACE = /[ \t\n\r]/u;
const PERCENT_RUN = /^(?:%[0-9A-Fa-f]{2})+$/u;
const FORM_CONTENT_TYPE = /^application\/x-www-form-urlencoded(?:\s*;|$)/iu;
/** `query:<name>` or `form:<name>`, optionally followed by `|json:<pointer>` into the JSON that value carries. */
const PAIR_FIELD = /^(query|form):([^|]+)(?:\|json:(\/.*))?$/su;
const JSON_FIELD = /^json:(\/.*)$/su;
/** `path:<n>`, the n-th segment of the path counted from zero. */
const PATH_FIELD = /^path:(0|[1-9]\d{0,2})$/u;
const HEADER_NAME = /^[!#$%&'*+.^_`|~0-9A-Za-z-]+$/u;
const UNSAFE_HEADER_VALUE = /[\r\n\0]/u;
/** Names the browser sets itself or forbids a script to set: the page's own fetch adds them again. */
const BROWSER_MANAGED_HEADER =
  /^(?:accept-charset|accept-encoding|access-control-request-headers|access-control-request-method|connection|content-length|cookie2?|date|dnt|expect|host|keep-alive|origin|priority|purpose|referer|te|trailer|transfer-encoding|upgrade|user-agent|via|sec-.*|proxy-.*)$/iu;

export interface ReplayTemplate {
  method: 'GET' | 'POST';
  url: string;
  headers: Record<string, string>;
  postData?: string;
}

/** One value of a replayable request that a replay may set, and nothing else about that request. */
export interface ReplayField {
  /**
   * `query:<name>`, `form:<name>`, `json:<pointer>`, `path:<n>`, or `query:<name>|json:<pointer>` /
   * `form:<name>|json:<pointer>` into JSON carried in one value.
   */
  field: string;
  /** Shown only for a number or text that is an integer. Other text is never shown. */
  value?: number | string;
  valueType: 'number' | 'numericString' | 'string';
}

export type PageOutcome =
  | { kind: 'response'; status: number; mimeType?: string; text?: string }
  | { kind: 'tooLarge'; status: number; mimeType?: string; bytes: number }
  | { kind: 'origin' }
  | { kind: 'redirect' }
  | { kind: 'aborted' }
  | { kind: 'error' };

/** Where one number or string of a JSON text stands, so it can be replaced without touching anything around it. */
interface Token {
  start: number;
  end: number;
  kind: 'number' | 'string';
}

/** Percent-decoded text, with the raw range each of its code units came from. */
interface Decoded {
  text: string;
  from: number[];
  to: number[];
}

/** One `name=value` segment of a query or form body, with its raw text kept so it can be written back unchanged. */
interface Pair {
  segment: string;
  rawName: string;
  rawValue: string;
  name?: string;
  value?: Decoded;
}

/** One value change: the range of text it replaces, what replaces it and the value as written. */
interface Edit {
  start: number;
  end: number;
  replacement: string;
  value: number | string;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function utf8Length(text: string): number {
  return new TextEncoder().encode(text).length;
}

/** The request's URL when the page made it on the capture origin with GET or POST. */
export function replayableRequest(method: unknown, rawUrl: unknown, origin: string): URL | undefined {
  if (typeof method !== 'string' || !REPLAY_METHODS.has(method) || typeof rawUrl !== 'string') return undefined;
  let url: URL;
  try {
    url = new URL(rawUrl);
  } catch {
    return undefined;
  }
  if (url.origin !== origin || url.username !== '' || url.password !== '') return undefined;
  return url;
}

/** The page-set headers worth sending again, or undefined when they are malformed or too large to hold. */
function keptHeaders(value: unknown): Record<string, string> | undefined {
  if (!isRecord(value)) return undefined;
  const kept: Record<string, string> = {};
  let size = 0;
  for (const [name, raw] of Object.entries(value)) {
    if (name.startsWith(':')) continue;
    if (!HEADER_NAME.test(name)) return undefined;
    if (BROWSER_MANAGED_HEADER.test(name)) continue;
    if (typeof raw !== 'string' || UNSAFE_HEADER_VALUE.test(raw)) return undefined;
    size += name.length + raw.length;
    if (size > MAX_HEADER_CHARS) return undefined;
    kept[name] = raw;
  }
  return kept;
}

/**
 * Private, bounded template of a page request. A request whose body Chrome did not hand over, or any part that
 * exceeds its bound, is not held at all, so it can never be replayed in a changed form.
 */
export function buildTemplate(input: {
  method?: unknown;
  url?: unknown;
  headers?: unknown;
  postData?: unknown;
  hasPostData?: unknown;
  origin: string;
}): ReplayTemplate | undefined {
  const url = replayableRequest(input.method, input.url, input.origin);
  if (!url) return undefined;
  url.hash = '';
  if (url.href.length > MAX_URL_CHARS) return undefined;
  const headers = keptHeaders(input.headers);
  if (!headers) return undefined;
  const method = input.method as 'GET' | 'POST';
  const hasBody = input.postData !== undefined || input.hasPostData === true;
  if (!hasBody) return { method, url: url.href, headers };
  if (method === 'GET' || typeof input.postData !== 'string' || utf8Length(input.postData) > MAX_BODY_BYTES) {
    return undefined;
  }
  return { method, url: url.href, headers, postData: input.postData };
}

function integerOf(text: string): number | undefined {
  if (!INTEGER_TEXT.test(text)) return undefined;
  const number = Number(text);
  return Number.isSafeInteger(number) ? number : undefined;
}

/** The text a replay writes: a safe integer as digits, or text within its bound. */
function textOf(value: unknown): string | undefined {
  if (typeof value === 'number') return Number.isSafeInteger(value) ? String(value) : undefined;
  return typeof value === 'string' && value.length <= MAX_TEXT_CHARS ? value : undefined;
}

/** Percent-encodes text for a query or form value; `'` too, which the URL parser would otherwise encode itself. */
function encoded(text: string): string | undefined {
  try {
    return encodeURIComponent(text).replaceAll("'", '%27');
  } catch {
    return undefined;
  }
}

function describeText(text: string): Omit<ReplayField, 'field'> {
  return integerOf(text) === undefined ? { valueType: 'string' } : { value: text, valueType: 'numericString' };
}

function pointerPart(name: string): string {
  return name.replaceAll('~', '~0').replaceAll('/', '~1');
}

/**
 * Every number and string of a JSON object or array by pointer, arrays included, or undefined when the text is not
 * one. A name that repeats leaves out everything under it, because the server reads only one of the copies.
 */
function scanJson(text: string): Map<string, Token> | undefined {
  try {
    const root: unknown = JSON.parse(text);
    if (typeof root !== 'object' || root === null) return undefined;
    const tokens = new Map<string, Token>();
    const seen = new Set<string>();
    const repeated = new Set<string>();
    let at = 0;
    const space = (): void => {
      while (at < text.length && JSON_SPACE.test(text[at]!)) at += 1;
    };
    const skipString = (): void => {
      at += 1;
      while (text[at] !== '"') at += text[at] === '\\' ? 2 : 1;
      at += 1;
    };
    const value = (pointer: string, depth: number): void => {
      space();
      if (seen.has(pointer)) repeated.add(pointer);
      seen.add(pointer);
      const start = at;
      const head = text[at]!;
      if (head === '{' || head === '[') {
        const close = head === '{' ? '}' : ']';
        let index = 0;
        at += 1;
        space();
        while (text[at] !== close) {
          let part = String(index);
          index += 1;
          if (head === '{') {
            const key = at;
            skipString();
            part = pointerPart(JSON.parse(text.slice(key, at)) as string);
            space();
            at += 1;
          }
          value(`${pointer}/${part}`, depth + 1);
          space();
          if (text[at] === ',') {
            at += 1;
            space();
          }
        }
        at += 1;
        return;
      }
      if (head === '"') skipString();
      else while (at < text.length && !',]}'.includes(text[at]!) && !JSON_SPACE.test(text[at]!)) at += 1;
      const kind = head === '"' ? 'string' : head === '-' || (head >= '0' && head <= '9') ? 'number' : undefined;
      if (kind && depth > 0 && depth <= MAX_DEPTH) tokens.set(pointer, { start, end: at, kind });
    };
    value('', 0);
    for (const pointer of repeated) {
      for (const key of tokens.keys()) if (key === pointer || key.startsWith(`${pointer}/`)) tokens.delete(key);
    }
    return tokens;
  } catch {
    return undefined;
  }
}

function jsonFields(text: string, tokens: Map<string, Token>, prefix: string): ReplayField[] {
  const found: ReplayField[] = [];
  for (const [pointer, token] of tokens) {
    const raw = text.slice(token.start, token.end);
    if (token.kind === 'string') {
      found.push({ field: `${prefix}${pointer}`, ...describeText(JSON.parse(raw) as string) });
    } else {
      const number = integerOf(raw);
      if (number !== undefined) found.push({ field: `${prefix}${pointer}`, value: number, valueType: 'number' });
    }
  }
  return found;
}

/** The change that sets the JSON value at the pointer, keeping its JSON type. A number takes an integer only. */
function jsonEdit(text: string, pointer: string, value: unknown): Edit | undefined {
  const token = scanJson(text)?.get(pointer);
  const next = textOf(value);
  if (!token || next === undefined) return undefined;
  if (token.kind === 'string')
    return { start: token.start, end: token.end, replacement: JSON.stringify(next), value: next };
  const number = integerOf(next);
  return number === undefined ? undefined : { start: token.start, end: token.end, replacement: next, value: number };
}

function hexByte(raw: string, at: number): number | undefined {
  const hex = raw.slice(at + 1, at + 3);
  return raw[at] === '%' && /^[0-9A-Fa-f]{2}$/u.test(hex) ? Number.parseInt(hex, 16) : undefined;
}

/** Decodes a query or form text (`+` is a space), or undefined when it is not valid percent-encoded UTF-8. */
function decodeRaw(raw: string): Decoded | undefined {
  const decoded: Decoded = { text: '', from: [], to: [] };
  let at = 0;
  while (at < raw.length) {
    const start = at;
    let piece: string;
    if (raw[at] === '+') {
      piece = ' ';
      at += 1;
    } else if (raw[at] === '%') {
      const lead = hexByte(raw, at) ?? 0x80;
      const bytes = lead < 0x80 ? 1 : lead >= 0xf0 ? 4 : lead >= 0xe0 ? 3 : lead >= 0xc0 ? 2 : 0;
      const run = raw.slice(at, at + 3 * bytes);
      if (bytes === 0 || !PERCENT_RUN.test(run) || run.length !== 3 * bytes) return undefined;
      try {
        piece = decodeURIComponent(run);
      } catch {
        return undefined;
      }
      at += run.length;
    } else {
      piece = String.fromCodePoint(raw.codePointAt(at)!);
      at += piece.length;
    }
    decoded.text += piece;
    for (let unit = 0; unit < piece.length; unit += 1) {
      decoded.from.push(start);
      decoded.to.push(at);
    }
  }
  return decoded;
}

function pairsOf(text: string): Pair[] {
  return text.split('&').map((segment) => {
    const at = segment.indexOf('=');
    const rawName = at < 0 ? segment : segment.slice(0, at);
    const rawValue = at < 0 ? '' : segment.slice(at + 1);
    const name = decodeRaw(rawName)?.text;
    const value = at < 0 ? undefined : decodeRaw(rawValue);
    return {
      segment,
      rawName,
      rawValue,
      ...(name === undefined ? {} : { name }),
      ...(value === undefined ? {} : { value }),
    };
  });
}

/** The one pair with this name, or undefined when the name is missing or repeats, because either would be a guess. */
function onlyPair(pairs: Pair[], name: string): Pair | undefined {
  const found = pairs.filter((pair) => pair.name === name);
  return found.length === 1 ? found[0] : undefined;
}

function pairFields(kind: 'query' | 'form', text: string): ReplayField[] {
  const pairs = pairsOf(text);
  const found: ReplayField[] = [];
  for (const pair of pairs) {
    if (!pair.name || pair.name.includes('|') || !pair.value || onlyPair(pairs, pair.name) !== pair) continue;
    const field = `${kind}:${pair.name}`;
    found.push({ field, ...describeText(pair.value.text) });
    const tokens = scanJson(pair.value.text);
    if (tokens) found.push(...jsonFields(pair.value.text, tokens, `${field}|json:`));
  }
  return found;
}

/**
 * Sets one pair's value, or one JSON value inside it, and keeps every other raw byte. Inside JSON only the raw
 * characters of the replaced value are rewritten, so the page's own encoding of everything else stays.
 */
function pairEdit(
  text: string,
  name: string,
  pointer: string | undefined,
  value: unknown,
): { text: string; value: number | string } | undefined {
  const pairs = pairsOf(text);
  const pair = onlyPair(pairs, name);
  if (!pair?.value) return undefined;
  let raw: string | undefined;
  let written: number | string | undefined;
  if (pointer === undefined) {
    written = textOf(value);
    raw = written === undefined ? undefined : encoded(written);
  } else {
    const edit = jsonEdit(pair.value.text, pointer, value);
    const replacement = edit && encoded(edit.replacement);
    if (edit && replacement !== undefined) {
      raw =
        pair.rawValue.slice(0, pair.value.from[edit.start]) +
        replacement +
        pair.rawValue.slice(pair.value.to[edit.end - 1]);
      written = edit.value;
    }
  }
  if (raw === undefined || written === undefined) return undefined;
  const next = pairs.map((item) => (item === pair ? `${item.rawName}=${raw}` : item.segment)).join('&');
  return { text: next, value: written };
}

function pathFields(url: URL): ReplayField[] {
  return url.pathname
    .slice(1)
    .split('/')
    .flatMap((segment, index) =>
      integerOf(segment) === undefined
        ? []
        : [{ field: `path:${index}`, value: segment, valueType: 'numericString' as const }],
    );
}

function isFormBody(template: ReplayTemplate): boolean {
  const contentType = Object.entries(template.headers).find(([name]) => name.toLowerCase() === 'content-type')?.[1];
  return contentType !== undefined && FORM_CONTENT_TYPE.test(contentType);
}

/** The values a replay may set on this request, named and typed, and nothing else about it. */
export function replayFields(template: ReplayTemplate): ReplayField[] {
  const url = new URL(template.url);
  const found = [...pathFields(url), ...pairFields('query', url.search.slice(1))];
  if (template.postData !== undefined) {
    const tokens = scanJson(template.postData);
    if (tokens) found.push(...jsonFields(template.postData, tokens, 'json:'));
    else if (isFormBody(template)) found.push(...pairFields('form', template.postData));
  }
  return found.slice(0, MAX_FIELDS);
}

/** The URL only when the browser will send it byte for byte, so nothing besides the one value changes. */
function sentAsIs(url: string): string | undefined {
  return url.length <= MAX_URL_CHARS && new URL(url).href === url ? url : undefined;
}

/**
 * The URL and body for the same request with exactly one value changed, and the value as written, or undefined when
 * that field does not name a settable value of this request, the value does not fit it, or anything else would change.
 */
export function patchTemplate(
  template: ReplayTemplate,
  field: string,
  value: unknown,
): { url: string; postData?: string; value: number | string } | undefined {
  const jsonField = JSON_FIELD.exec(field);
  if (jsonField) {
    const body = template.postData;
    const edit = body === undefined ? undefined : jsonEdit(body, jsonField[1]!, value);
    if (body === undefined || !edit) return undefined;
    const postData = body.slice(0, edit.start) + edit.replacement + body.slice(edit.end);
    return utf8Length(postData) > MAX_BODY_BYTES ? undefined : { url: template.url, postData, value: edit.value };
  }
  const pathField = PATH_FIELD.exec(field);
  if (pathField) {
    const url = new URL(template.url);
    const segments = url.pathname.slice(1).split('/');
    const index = Number(pathField[1]);
    const number = integerOf(textOf(value) ?? '');
    if (index >= segments.length || integerOf(segments[index]!) === undefined || number === undefined) return undefined;
    segments[index] = String(number);
    const next = sentAsIs(`${url.origin}/${segments.join('/')}${url.search}`);
    return next ? { url: next, value: String(number) } : undefined;
  }
  const pairField = PAIR_FIELD.exec(field);
  if (!pairField) return undefined;
  const [, kind, name, pointer] = pairField;
  if (kind === 'form') {
    if (template.postData === undefined || !isFormBody(template)) return undefined;
    const patched = pairEdit(template.postData, name!, pointer, value);
    if (!patched || utf8Length(patched.text) > MAX_BODY_BYTES) return undefined;
    return { url: template.url, postData: patched.text, value: patched.value };
  }
  const at = template.url.indexOf('?');
  const patched = at < 0 ? undefined : pairEdit(template.url.slice(at + 1), name!, pointer, value);
  const next = patched && sentAsIs(`${template.url.slice(0, at)}?${patched.text}`);
  return patched && next ? { url: next, value: patched.value } : undefined;
}

function slotName(operation: string): string {
  if (!OPERATION_NAME.test(operation)) throw new Error('The replay operation name is not valid');
  return `${SLOT_PREFIX}${operation}`;
}

/**
 * Source run in the page itself, so cookies, Origin and SameSite behave as for the page's own request. It checks the
 * origin first, follows no redirect, reads the body as a bounded stream and answers with a fixed shape: never an
 * error message, which could repeat a header value. A private per-operation handle lets a cancel abort it.
 */
export function replayExpression(
  plan: { method: 'GET' | 'POST'; url: string; headers: Record<string, string>; postData?: string },
  options: { origin: string; maxBytes: number; timeoutMs: number; operation: string },
): string {
  const spec = JSON.stringify({ ...plan, ...options, slot: slotName(options.operation) });
  return `(async () => {
  const spec = ${spec};
  if (location.origin !== spec.origin) return { kind: 'origin' };
  if (globalThis[spec.slot] !== undefined) {
    delete globalThis[spec.slot];
    return { kind: 'aborted' };
  }
  const controller = new AbortController();
  Object.defineProperty(globalThis, spec.slot, { value: controller, configurable: true });
  const timer = setTimeout(() => controller.abort(), spec.timeoutMs);
  try {
    const init = { method: spec.method, headers: spec.headers, credentials: 'same-origin', redirect: 'manual', cache: 'no-store', signal: controller.signal };
    if (spec.postData !== undefined) init.body = spec.postData;
    const response = await fetch(spec.url, init);
    if (response.type !== 'basic' || response.redirected || response.url !== spec.url) return { kind: 'redirect' };
    const mime = String(response.headers.get('content-type') || '').split(';')[0].trim().toLowerCase();
    const head = mime === '' ? {} : { mimeType: mime };
    if (response.status !== 200) {
      try { await response.body.cancel(); } catch (ignored) {}
      return { kind: 'response', status: response.status, ...head };
    }
    const reader = response.body.getReader();
    const chunks = [];
    let total = 0;
    for (;;) {
      const step = await reader.read();
      if (step.done) break;
      total += step.value.byteLength;
      if (total > spec.maxBytes) {
        controller.abort();
        try { await reader.cancel(); } catch (ignored) {}
        return { kind: 'tooLarge', status: 200, ...head, bytes: total };
      }
      chunks.push(step.value);
    }
    const merged = new Uint8Array(total);
    let at = 0;
    for (const chunk of chunks) { merged.set(chunk, at); at += chunk.byteLength; }
    return { kind: 'response', status: 200, ...head, text: new TextDecoder().decode(merged) };
  } catch (failure) {
    return { kind: controller.signal.aborted ? 'aborted' : 'error' };
  } finally {
    clearTimeout(timer);
    delete globalThis[spec.slot];
  }
})()`;
}

/**
 * Source that stops one operation. A request already running is aborted. If the request has not begun, a marker is left
 * that makes it return without fetching, so a cancel that overtakes its request still wins. It answers true only when
 * one of the two happened.
 */
export function cancelExpression(operation: string): string {
  const slot = JSON.stringify(slotName(operation));
  return `(() => {
  const slot = ${slot};
  const handle = globalThis[slot];
  if (handle !== undefined) {
    if (typeof handle.abort !== 'function') return handle.cancelled === true;
    handle.abort();
    return true;
  }
  Object.defineProperty(globalThis, slot, { value: { cancelled: true }, configurable: true });
  setTimeout(() => { delete globalThis[slot]; }, ${TOMBSTONE_MS});
  return true;
})()`;
}

/** The page's answer when it has exactly the shape the expression produces, otherwise undefined. */
export function readPageOutcome(value: unknown): PageOutcome | undefined {
  if (!isRecord(value)) return undefined;
  const mime =
    typeof value.mimeType === 'string' && value.mimeType.length <= MAX_MIME_CHARS ? { mimeType: value.mimeType } : {};
  switch (value.kind) {
    case 'origin':
    case 'redirect':
    case 'aborted':
    case 'error':
      return { kind: value.kind };
    case 'response':
      if (!Number.isInteger(value.status) || (value.status as number) < 0) return undefined;
      return {
        kind: 'response',
        status: value.status as number,
        ...mime,
        ...(typeof value.text === 'string' ? { text: value.text } : {}),
      };
    case 'tooLarge':
      if (!Number.isInteger(value.status) || !Number.isSafeInteger(value.bytes) || (value.bytes as number) < 0) {
        return undefined;
      }
      return { kind: 'tooLarge', status: value.status as number, ...mime, bytes: value.bytes as number };
    default:
      return undefined;
  }
}
