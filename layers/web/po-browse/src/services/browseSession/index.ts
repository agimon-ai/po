import type { PoCodemodeNamespace, PoCodemodeRun } from '@agimon-ai/po-core/codemode';
import { Cause, Effect } from 'effect';

import type {
  PoBrowseCapturedResponse,
  PoBrowseDownload,
  PoBrowseLaunch,
  PoBrowseNetworkCapture,
  PoBrowseReplayField,
  PoBrowseReplayResult,
  PoBrowseResponseBody,
  PoBrowseSession,
} from '../browse/type';
import { isLiveRun, LIVE_BROWSE_ALLOWLIST } from '../browserNamespace/live';
import { runProvider } from '../browseRuntime';
import type { BrowserMembers } from './type';

const TARGET_FIELDS = ['uid', 'role', 'name', 'text', 'label', 'selector', 'xpath', 'exact'] as const;
const CAPTURE_STATES: readonly string[] = ['pending', 'complete', 'failed', 'redirected'];
const CAPTURED_ID_PREFIX = 'cap-';
const UNREADABLE_NETWORK = 'The browser returned an unreadable network result.';
const UNREADABLE_REPLAY = 'The browser returned an unreadable replay result.';
/** Keep screenshots small enough to pass to a review model. */
const SCREENSHOT_FORMAT = { type: 'jpeg', quality: 70 } as const;
/** What a run without `run.operation` may call: it cannot be reviewed by operation hooks, so it may only look. */
const READ_ONLY: readonly string[] = ['navigate', 'snapshot', 'inspect', 'screenshot', 'waitFor', 'closeOwnedPages'];

/** Same surface, but every member that acts on a page refuses. */
function readOnly(session: PoBrowseSession): PoBrowseSession {
  return Object.fromEntries(
    Object.entries(session).map(([name, call]) => [
      name,
      READ_ONLY.includes(name)
        ? call
        : async () => {
            throw new Error(
              `The session browser is read-only for a run without operation hooks, such as a hook's own: ${name} is refused.`,
            );
          },
    ]),
  ) as unknown as PoBrowseSession;
}

/** Only the named fields that are set, so a caller cannot pass a launch command or an output path through. */
function pick(input: object | undefined, keys: readonly string[]): Record<string, unknown> {
  const source = (input ?? {}) as Record<string, unknown>;
  return Object.fromEntries(keys.filter((key) => source[key] !== undefined).map((key) => [key, source[key]]));
}

function member(members: BrowserMembers, name: string): (options?: unknown) => Promise<unknown> {
  const found = members[name];
  if (typeof found !== 'function') throw new Error(`The browser does not provide ${name}.`);
  return found as (options?: unknown) => Promise<unknown>;
}

function parseResult(text: unknown, what: string): Record<string, unknown> {
  const unreadable = `The browser returned an unreadable ${what} result.`;
  if (typeof text !== 'string') throw new Error(unreadable);
  let value: unknown;
  try {
    value = JSON.parse(text);
  } catch (error) {
    throw new Error(unreadable, { cause: error });
  }
  if (typeof value !== 'object' || value === null || Array.isArray(value)) throw new Error(unreadable);
  return value as Record<string, unknown>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

/** Only the named outcome shapes, so nothing else the browser returned is passed on. */
function responseBody(value: unknown): PoBrowseResponseBody {
  if (isRecord(value)) {
    if (value.outcome === 'pending') return { outcome: 'pending' };
    if (value.outcome === 'ok' && typeof value.text === 'string' && typeof value.bytes === 'number') {
      return { outcome: 'ok', text: value.text, bytes: value.bytes };
    }
    if (value.outcome === 'tooLarge' && typeof value.limit === 'number') {
      return {
        outcome: 'tooLarge',
        limit: value.limit,
        ...(typeof value.bytes === 'number' ? { bytes: value.bytes } : {}),
      };
    }
    if ((value.outcome === 'unsupported' || value.outcome === 'unavailable') && typeof value.reason === 'string') {
      return { outcome: value.outcome, reason: value.reason };
    }
  }
  throw new Error(UNREADABLE_NETWORK);
}

/** A replay field's name and type, with its value only for a number or integer text; undefined for anything else. */
function replayField(value: unknown): PoBrowseReplayField | undefined {
  if (!isRecord(value) || typeof value.field !== 'string') return undefined;
  // Other text is never passed on, even if the browser sent it.
  if (value.valueType === 'string') return { field: value.field, valueType: 'string' };
  const integer =
    value.valueType === 'number'
      ? Number.isSafeInteger(value.value)
      : value.valueType === 'numericString' &&
        typeof value.value === 'string' &&
        /^-?(?:0|[1-9]\d{0,15})$/u.test(value.value);
  if (!integer) return undefined;
  return {
    field: value.field,
    value: value.value as number | string,
    valueType: value.valueType as 'number' | 'numericString',
  };
}

function replayFields(value: unknown): PoBrowseReplayField[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const fields = value.map(replayField).filter((field): field is PoBrowseReplayField => field !== undefined);
  return fields.length > 0 ? fields : undefined;
}

/** The captured response's own fields only: never request headers, cookies or post data. */
function capturedResponse(value: unknown): PoBrowseCapturedResponse {
  if (
    !isRecord(value) ||
    typeof value.id !== 'string' ||
    typeof value.url !== 'string' ||
    typeof value.method !== 'string' ||
    typeof value.resourceType !== 'string' ||
    typeof value.state !== 'string' ||
    !CAPTURE_STATES.includes(value.state)
  ) {
    throw new Error(UNREADABLE_NETWORK);
  }
  return {
    id: value.id,
    url: value.url,
    method: value.method,
    resourceType: value.resourceType,
    ...(typeof value.timestamp === 'string' ? { timestamp: value.timestamp } : {}),
    ...(typeof value.status === 'number' ? { status: value.status } : {}),
    ...(typeof value.mimeType === 'string' ? { mimeType: value.mimeType } : {}),
    state: value.state as PoBrowseCapturedResponse['state'],
    ...(typeof value.bytes === 'number' ? { bytes: value.bytes } : {}),
    ...(value.responseBody === undefined ? {} : { responseBody: responseBody(value.responseBody) }),
    ...(replayFields(value.replayFields) === undefined ? {} : { replayFields: replayFields(value.replayFields) }),
  };
}

/** Exactly the replay result fields, with a body that is final: a replay never answers pending. */
function replayResult(value: Record<string, unknown>): PoBrowseReplayResult {
  const unreadable = () => new Error(UNREADABLE_REPLAY);
  const count = (item: unknown): item is number => Number.isSafeInteger(item) && (item as number) >= 0;
  if (
    typeof value.captureId !== 'string' ||
    typeof value.requestId !== 'string' ||
    !value.requestId.startsWith(CAPTURED_ID_PREFIX) ||
    typeof value.field !== 'string' ||
    (typeof value.value !== 'number' && typeof value.value !== 'string') ||
    !count(value.status) ||
    !count(value.used) ||
    !count(value.remaining) ||
    !isRecord(value.responseBody)
  ) {
    throw unreadable();
  }
  let body: PoBrowseResponseBody;
  try {
    body = responseBody(value.responseBody);
  } catch (error) {
    throw new Error(UNREADABLE_REPLAY, { cause: error });
  }
  if (body.outcome === 'pending') throw unreadable();
  return {
    captureId: value.captureId,
    requestId: value.requestId,
    field: value.field,
    value: value.value,
    status: value.status,
    ...(typeof value.mimeType === 'string' ? { mimeType: value.mimeType } : {}),
    ...(count(value.bytes) ? { bytes: value.bytes } : {}),
    responseBody: body,
    used: value.used,
    remaining: value.remaining,
  };
}

function networkCapture(value: unknown): PoBrowseNetworkCapture {
  if (!isRecord(value) || typeof value.active !== 'boolean') return { active: false };
  return {
    active: value.active,
    ...(typeof value.origin === 'string' ? { origin: value.origin } : {}),
    ...(typeof value.urlPattern === 'string' ? { urlPattern: value.urlPattern } : {}),
    ...(typeof value.maxResponseBodyBytes === 'number' ? { maxResponseBodyBytes: value.maxResponseBodyBytes } : {}),
    ...(typeof value.generation === 'number' ? { generation: value.generation } : {}),
    ...(typeof value.captureId === 'string' ? { captureId: value.captureId } : {}),
    ...(value.cleanup === 'cancel-failed' ? { cleanup: value.cleanup } : {}),
    ...(typeof value.expiresAt === 'string' ? { expiresAt: value.expiresAt } : {}),
  };
}

/** Wraps one run's `browser` members in the narrow facade other extensions are given. */
export function createBrowseSession(
  members: BrowserMembers,
  peek = false,
  signal?: AbortSignal,
  live = false,
): PoBrowseSession {
  const invoke =
    (name: string) =>
    (...args: [] | [unknown]) =>
      Effect.tryPromise({ try: () => member(members, name)(...args), catch: (cause) => new Cause.UnknownError(cause) });
  const inspect = Effect.fnUntraced(function* (input: Parameters<PoBrowseSession['inspect']>[0]) {
    let target = pick(input, TARGET_FIELDS);
    if (input.ref !== undefined) {
      if (!input.pageId || !/^[a-f0-9-]{36}$/.test(input.ref) || Object.keys(target).length > 0)
        throw new Error('Give a valid element ref with its pageId, without another locator.');
      target = { selector: `[data-po-ref="${input.ref}"]` };
    }
    if (!TARGET_FIELDS.some((key) => key !== 'exact' && target[key] !== undefined))
      throw new Error('Give a locator or an element ref to inspect.');
    const result = parseResult(
      yield* invoke('inspectElement')({ ...target, ...pick(input, ['pageId']), markRef: !live }),
      'element inspection',
    );
    if (result.matched === false || (input.ref && result.matchCount !== 1)) return null;
    const element = result.element;
    if (
      !isRecord(element) ||
      typeof element.tagName !== 'string' ||
      typeof element.role !== 'string' ||
      !isRecord(element.field)
    )
      throw new Error('The browser returned an unreadable element inspection.');
    const field = element.field;
    const editable = field.contentEditable === true || ['input', 'textarea'].includes(element.tagName);
    const text =
      field.inputType === 'password'
        ? undefined
        : field.contentEditable
          ? field.editableText
          : editable
            ? element.value
            : undefined;
    const rect = isRecord(field.topRect) ? field.topRect : undefined;
    return {
      tagName: element.tagName,
      role: element.role,
      ...(typeof field.ref === 'string' ? { ref: field.ref } : {}),
      ...(typeof element.enabled === 'boolean' ? { enabled: element.enabled } : {}),
      // safety-cap: bound inspected field metadata for form review
      ...(typeof element.accessibleName === 'string' ? { accessibleName: element.accessibleName.slice(0, 200) } : {}),
      ...(typeof text === 'string'
        ? // safety-cap: bound inspected field text payload
          { text: text.slice(0, 65536), textTruncated: field.textTruncated === true || text.length > 65536 }
        : {}),
      ...(typeof field.outline === 'string' ? { structure: field.outline } : {}),
      ...(rect &&
      typeof rect.x === 'number' &&
      typeof rect.y === 'number' &&
      typeof rect.width === 'number' &&
      typeof rect.height === 'number'
        ? { rect: { x: rect.x, y: rect.y, width: rect.width, height: rect.height } }
        : {}),
    };
  });
  return {
    launch(input): Promise<PoBrowseLaunch> {
      return runProvider(
        Effect.gen(function* () {
          if (input.mode !== 'extension') throw new Error('The session browser opens only in extension mode.');
          if (input.resource !== undefined) {
            if (typeof input.resource !== 'string' || !input.resource.trim() || input.profileName !== undefined)
              throw new Error('Give one browser resource without a profile name.');
            if (Object.keys(input).some((key) => !['mode', 'resource', 'url'].includes(key)))
              throw new Error('Browser resource conflicts with launch options.');
          } else if (typeof input.profileName !== 'string' || input.profileName.trim() === '') {
            throw new Error('A browser profile name is required.');
          }
          const result = parseResult(
            yield* invoke('launch')(pick(input, ['mode', 'profileName', 'resource', 'url'])),
            'launch',
          );
          if (result.mode !== 'extension') throw new Error('The browser did not open in extension mode.');
          if (typeof result.browserId !== 'string' || typeof result.pageId !== 'string') {
            throw new Error('The browser returned an unreadable launch result.');
          }
          return {
            browserId: result.browserId,
            pageId: result.pageId,
            url: typeof result.url === 'string' ? result.url : '',
            mode: 'extension' as const,
            ...(typeof result.warning === 'string' ? { warning: result.warning } : {}),
          };
        }),
        signal,
      );
    },
    navigate(input) {
      return runProvider(Effect.asVoid(invoke('navigate')(pick(input, ['url', 'pageId']))), signal);
    },
    snapshot(input) {
      return runProvider(
        Effect.gen(function* () {
          return String(
            yield* invoke('snapshot')({
              ...pick(input, ['search', 'fresh', 'root', 'pageId']),
              ...(peek ? { peek } : {}),
            }),
          );
        }),
        signal,
      );
    },
    inspect: (input) => runProvider(inspect(input), signal),
    screenshot(input) {
      return runProvider(
        Effect.gen(function* () {
          if ((input?.ref !== undefined && input.clip !== undefined) || (input?.fullPage && (input.clip || input.ref)))
            throw new Error('Choose one of fullPage, clip or ref.');
          let clip = input?.clip;
          if (input?.ref !== undefined) {
            const target = yield* inspect({ pageId: input.pageId, ref: input.ref });
            const box = target?.rect;
            if (!box || box.x + box.width < 1 || box.y + box.height < 1 || box.width < 1 || box.height < 1)
              throw new Error('The element ref does not have a capturable box.');
            const x = Math.max(0, box.x);
            const y = Math.max(0, box.y);
            clip = { x, y, width: box.width + box.x - x, height: box.height + box.y - y };
          }
          const result = yield* invoke('screenshot')({
            ...pick(input, ['pageId', 'fullPage']),
            ...(clip ? { clip } : {}),
            ...SCREENSHOT_FORMAT,
          });
          const image = isRecord(result) && Array.isArray(result.images) ? (result.images[0] as unknown) : undefined;
          if (!isRecord(image) || typeof image.data !== 'string' || typeof image.mimeType !== 'string') {
            throw new Error(
              isRecord(result) && typeof result.text === 'string' && result.text.trim()
                ? result.text.trim()
                : 'The browser returned no screenshot.',
            );
          }
          return { data: image.data, mimeType: image.mimeType };
        }),
        signal,
      );
    },
    click(input) {
      return runProvider(Effect.asVoid(invoke('click')(pick(input, [...TARGET_FIELDS, 'pageId']))), signal);
    },
    fill(input) {
      return runProvider(Effect.asVoid(invoke('fill')(pick(input, [...TARGET_FIELDS, 'value', 'pageId']))), signal);
    },
    pressKey(input) {
      return runProvider(Effect.asVoid(invoke('pressKey')(pick(input, ['key', 'pageId']))), signal);
    },
    waitFor(input) {
      return runProvider(
        Effect.gen(function* () {
          if ((input.selector === undefined) === (input.text === undefined)) {
            throw new Error('Give either a selector or text to wait for.');
          }
          yield* invoke('waitFor')({
            type: input.selector === undefined ? 'text' : 'element',
            ...pick(input, ['selector', 'text', 'pageId']),
            ...(input.timeoutMs === undefined ? {} : { timeout: input.timeoutMs }),
          });
        }),
        signal,
      );
    },
    download(input): Promise<PoBrowseDownload> {
      return runProvider(
        Effect.gen(function* () {
          const result = parseResult(
            yield* invoke('download')(pick(input, [...TARGET_FIELDS, 'pageId', 'timeoutMs', 'maxBytes', 'filename'])),
            'download',
          );
          if (
            typeof result.path !== 'string' ||
            typeof result.filename !== 'string' ||
            typeof result.bytes !== 'number' ||
            typeof result.sha256 !== 'string'
          ) {
            throw new Error('The browser returned an unreadable download result.');
          }
          return {
            path: result.path,
            filename: result.filename,
            bytes: result.bytes,
            sha256: result.sha256,
            sourceUrl: typeof result.sourceUrl === 'string' ? result.sourceUrl : '',
          };
        }),
        signal,
      );
    },
    listNetworkRequests(input) {
      return runProvider(
        Effect.gen(function* () {
          const result = parseResult(
            yield* invoke('listNetworkRequests')(
              pick(input, ['captureResponseBodies', 'urlPattern', 'maxResponseBodyBytes', 'replayable', 'pageId']),
            ),
            'network list',
          );
          if (result.captured !== undefined && !Array.isArray(result.captured)) throw new Error(UNREADABLE_NETWORK);
          return {
            capture: networkCapture(result.capture),
            captured: ((result.captured ?? []) as unknown[]).map(capturedResponse),
          };
        }),
        signal,
      );
    },
    getNetworkRequest(input) {
      return runProvider(
        Effect.gen(function* () {
          if (typeof input.requestId !== 'string' || !input.requestId.startsWith(CAPTURED_ID_PREFIX)) {
            throw new Error(`The session browser reads captured responses only: use a ${CAPTURED_ID_PREFIX}N id.`);
          }
          const result = parseResult(
            yield* invoke('getNetworkRequest')(pick(input, ['requestId', 'includeResponseBody', 'pageId'])),
            'network request',
          );
          return capturedResponse(result);
        }),
        signal,
      );
    },
    replayCapturedRequest(input) {
      return runProvider(
        Effect.gen(function* () {
          if (typeof input.requestId !== 'string' || !input.requestId.startsWith(CAPTURED_ID_PREFIX)) {
            throw new Error(`The session browser replays captured requests only: use a ${CAPTURED_ID_PREFIX}N id.`);
          }
          return replayResult(
            parseResult(
              yield* invoke('replayCapturedRequest')(
                pick(input, ['pageId', 'captureId', 'requestId', 'field', 'value']),
              ),
              'replay',
            ),
          );
        }),
        signal,
      );
    },
    closeOwnedPages() {
      return runProvider(Effect.asVoid(invoke('closeOwnedPages')()), signal);
    },
  };
}

/**
 * Binds a caller's own run to the session's shared `browser` namespace, so page ownership, cancellation,
 * unattended marking and profile rules are the browser's own. Another session's run is refused, and a run
 * without `run.operation` (such as a hook's own run) gets a read-only session.
 */
export function createBrowseBinder(
  namespace: PoCodemodeNamespace,
  sessionId: string | undefined,
): (run: PoCodemodeRun) => PoBrowseSession {
  return (run) => {
    if (sessionId === undefined) throw new Error('The browser service needs a session.');
    if (run.sessionId !== sessionId) throw new Error('The browser belongs to another session.');
    const live = isLiveRun(run);
    const session = createBrowseSession(namespace.bind(run), live || run.operation === undefined, run.signal, live);
    if (live) {
      const allowed: readonly string[] = LIVE_BROWSE_ALLOWLIST;
      return Object.fromEntries(
        Object.entries(session).map(([key, method]) => [
          key,
          allowed.includes(key)
            ? method
            : async () => {
                throw new Error('live_browse_member_not_allowed');
              },
        ]),
      ) as unknown as PoBrowseSession;
    }
    return run.operation === undefined ? readOnly(session) : session;
  };
}
