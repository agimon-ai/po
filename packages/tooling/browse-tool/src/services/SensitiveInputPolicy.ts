/**
 * SensitiveInputPolicy
 *
 * Profile-bound login input. A host that owns a profile session (po-browse) runs a tool call
 * inside `runWithSensitiveInput`, and fill and type then accept `{{ secrets.NAME }}` and
 * `{{ env.NAME }}` (plus legacy `${...}`) templates. Values are resolved host-side for the pinned
 * target frame origin, typed through a private path, and never returned, logged or captured.
 */

import {
  hasInputTemplate,
  parseInputTemplate as parseTemplate,
  renderInputTemplate,
  type InputTemplatePart,
} from '@agimon-ai/po-config/inputTemplate';
import type { ElementHandle, Frame, Locator, Page } from 'playwright';

import { SensitiveInputError } from '../dataTypes/SensitiveInputError.js';
import type { AsyncContextCarrier, AsyncContextService } from '../types/index.js';

export { hasInputTemplate };
export type { InputTemplatePart };

/** Supplied per call by the host that owns the profile session; never built from tool arguments. */
export interface SensitiveInputPolicy {
  /** Exact HTTP(S) origins that may receive a resolved secret. */
  readonly allowedOrigins: readonly string[];
  /** Profile selection generation this policy was built for. */
  readonly generation: number;
  /** The live generation; a value resolved under an older one is discarded. */
  currentGeneration(): number;
  /** Aborts when the profile selection changes or the session closes. */
  readonly signal: AbortSignal;
  resolveSecret(name: string, origin: string, signal: AbortSignal): Promise<string>;
  /** A declared profile env value, or undefined when the name is not declared. */
  readEnv(name: string): string | undefined;
  /** Called with every resolved secret before it is typed, so the host can redact it everywhere. */
  onResolved(value: string): void;
}

const SENSITIVE_INPUT_FAILED = 'Sensitive input failed';

let boundPolicyAsyncContext: AsyncContextService | undefined;
let policyStorage: AsyncContextCarrier<SensitiveInputPolicy> | undefined;

/** Bind sensitive-input policy storage to the host AsyncContext service. */
export function bindSensitiveInputAsyncContext(asyncContext: AsyncContextService): void {
  if (policyStorage && boundPolicyAsyncContext === asyncContext) return;
  boundPolicyAsyncContext = asyncContext;
  policyStorage = asyncContext.create<SensitiveInputPolicy>();
}
const CAPTURE_SUPPRESSED = 'Capture is suppressed on a page that received sensitive input';
const DEFAULT_RUNTIME_ID = 'default';
const DEFAULT_GENERATION = 0;

/** Scope isolating capture suppression by runtime, generation, and optional live page token. */
export interface CaptureSuppressionScope {
  /** Runtime identifier isolating suppression across separate browse runtimes. */
  readonly runtimeId?: string;
  /** Generation isolating suppression across profile/browser/page generations sharing a pageId. */
  readonly generation?: number;
  /** Live page object (or PageEntry for extension pages) fencing stale suppression across page replacement. */
  readonly pageToken?: object;
  /** Optional warning emitter when a capture invalidation listener throws. */
  readonly emitWarning?: (message: string, options?: { readonly code?: string }) => void;
  /** Optional injected logger for redacted warnings when emitWarning is omitted or throws. */
  readonly logger?: { readonly warn: (message: string, context?: Record<string, unknown>) => void };
}

/** Emitted synchronously when capture suppression is entered for a scope. */
export interface CaptureSuppressionEvent {
  readonly pageId: string;
  readonly runtimeId: string;
  readonly generation: number;
}

interface SuppressionEntry {
  readonly key: string;
  readonly pageId: string;
  readonly runtimeId: string;
  readonly generation: number;
  readonly pageToken?: object;
}

const suppressedEntries = new Map<string, SuppressionEntry>();
const suppressionListeners = new Set<(event: CaptureSuppressionEvent) => void>();
const runtimeSuppressionIds = new WeakMap<object, string>();
let nextRuntimeSuppressionId = 1;
const tracedContexts = new WeakSet<object>();

/** Shared restricted Liquid interpolation, with a safe browser-facing error. */
export function parseInputTemplate(value: string): InputTemplatePart[] {
  try {
    return parseTemplate(value);
  } catch {
    throw new SensitiveInputError({ message: 'Unsupported input template' });
  }
}

/** Runs `fn` with `policy` as the ambient sensitive-input policy; undefined runs without one. */
export function runWithSensitiveInput<T>(policy: SensitiveInputPolicy | undefined, fn: () => T): T {
  if (!policy) return fn();
  if (!policyStorage) {
    throw new Error('runWithSensitiveInput requires AsyncContext to be bound from composition.');
  }
  return policyStorage.run(policy, fn);
}

export function readSensitiveInputPolicy(): SensitiveInputPolicy | undefined {
  return policyStorage?.current();
}

/** The HTTP(S) origin of `url`; anything else cannot receive a secret. */
export function sensitiveOrigin(url: string): string {
  let parsed: URL;
  try {
    parsed = new URL(url);
  } catch {
    throw new SensitiveInputError({ message: 'Sensitive input target origin is unsupported' });
  }
  if (!['http:', 'https:'].includes(parsed.protocol) || parsed.username || parsed.password) {
    throw new SensitiveInputError({ message: 'Sensitive input target origin is unsupported' });
  }
  return parsed.origin;
}

/** Resolves every reference for `origin`, then refuses the value if the profile changed meanwhile. */
export async function resolveInputTemplate(
  parts: readonly InputTemplatePart[],
  policy: SensitiveInputPolicy,
  origin: string,
): Promise<string> {
  const usesSecret = parts.some((part) => part.kind === 'secret');
  if (usesSecret && !policy.allowedOrigins.includes(origin)) {
    throw new SensitiveInputError({ message: 'Sensitive input origin is not authorized' });
  }
  const value = await renderInputTemplate(parts, {
    signal: policy.signal,
    readEnv: (name) => policy.readEnv(name),
    resolveSecret: (name) => policy.resolveSecret(name, origin, policy.signal),
    onResolved: (secret) => policy.onResolved(secret),
  });
  if (policy.signal.aborted || policy.currentGeneration() !== policy.generation) {
    throw new SensitiveInputError({ message: 'Profile changed during sensitive input' });
  }
  return value;
}

/** A safe message for any failure on the sensitive path: ours pass through, others become generic. */
export function sensitiveInputMessage(error: unknown): string {
  return error instanceof SensitiveInputError ? error.message : SENSITIVE_INPUT_FAILED;
}

function normalizeScope(scope?: CaptureSuppressionScope): {
  runtimeId: string;
  generation: number;
  pageToken?: object;
} {
  return {
    runtimeId: scope?.runtimeId ?? DEFAULT_RUNTIME_ID,
    generation: scope?.generation ?? DEFAULT_GENERATION,
    pageToken: scope?.pageToken,
  };
}

function suppressionKey(pageId: string, runtimeId: string, generation: number): string {
  return JSON.stringify([runtimeId, generation, pageId]);
}

function redactedErrorKind(error: unknown): string {
  if (error instanceof SensitiveInputError) return 'SensitiveInputError';
  if (error instanceof Error) return 'Error';
  return typeof error;
}

function notifyCaptureSuppressed(
  event: CaptureSuppressionEvent,
  emitWarning?: (message: string, options?: { readonly code?: string }) => void,
  logger?: { readonly warn: (message: string, context?: Record<string, unknown>) => void },
): void {
  for (const listener of suppressionListeners) {
    try {
      listener(event);
    } catch (error) {
      // Never expose a listener's exception message, stack, or page details on the sensitive input path.
      const message = 'A capture invalidation listener failed. Capture remains suppressed.';
      const errorKind = redactedErrorKind(error);
      if (emitWarning) {
        try {
          emitWarning(message, { code: 'BROWSE_CAPTURE_INVALIDATION_FAILED' });
        } catch (emitError) {
          // Documented fallback: isolate warning emitter failure so remaining listeners run and capture stays suppressed.
          logger?.warn(message, {
            code: 'BROWSE_CAPTURE_INVALIDATION_FAILED',
            errorKind,
            warningEmitterErrorKind: redactedErrorKind(emitError),
          });
        }
      } else {
        logger?.warn(message, { code: 'BROWSE_CAPTURE_INVALIDATION_FAILED', errorKind });
      }
    }
  }
}

/** Returns a stable process-local suppression runtime id for a runtime token (e.g. its PageRegistry). */
export function getRuntimeSuppressionId(runtimeToken: object): string {
  let id = runtimeSuppressionIds.get(runtimeToken);
  if (!id) {
    id = `runtime-${nextRuntimeSuppressionId++}`;
    runtimeSuppressionIds.set(runtimeToken, id);
  }
  return id;
}

/** Registers a synchronous callback invoked when capture suppression is entered. Returns an unsubscribe function. */
export function onCaptureSuppressed(listener: (event: CaptureSuppressionEvent) => void): () => void {
  suppressionListeners.add(listener);
  return () => {
    suppressionListeners.delete(listener);
  };
}

/**
 * Suppresses screenshots, live-view frames, traces and recordings on `pageId` within `scope`
 * until its main frame navigates (Playwright) or it closes (extension pages report no navigation to the host).
 */
export function suppressCapture(pageId: string, page?: Page, scope?: CaptureSuppressionScope): void {
  const { runtimeId, generation, pageToken } = normalizeScope(scope);
  const key = suppressionKey(pageId, runtimeId, generation);
  if (suppressedEntries.has(key)) return;
  suppressedEntries.set(key, { key, pageId, runtimeId, generation, pageToken });
  notifyCaptureSuppressed({ pageId, runtimeId, generation }, scope?.emitWarning, scope?.logger);
  if (!page) return;
  const cleanup = () => {
    suppressedEntries.delete(key);
    page.off('framenavigated', release);
    page.off('close', onClose);
  };
  const release = (frame: Frame) => {
    if (frame !== page.mainFrame()) return;
    cleanup();
  };
  const onClose = () => {
    cleanup();
  };
  page.on('framenavigated', release);
  page.once('close', onClose);
}

/**
 * Checks whether capture is suppressed on `pageId`.
 * When `scope` is provided, performs an exact `(runtimeId, generation, pageId)` match.
 * When omitted, fails closed if any active suppression matches `pageId`.
 */
export function isCaptureSuppressed(pageId: string, scope?: CaptureSuppressionScope): boolean {
  if (scope !== undefined) {
    const { runtimeId, generation } = normalizeScope(scope);
    return suppressedEntries.has(suppressionKey(pageId, runtimeId, generation));
  }
  for (const entry of suppressedEntries.values()) {
    if (entry.pageId === pageId) return true;
  }
  return false;
}

/**
 * Checks whether capture is suppressed for a live page within `runtimeId`,
 * fencing out suppressions belonging to other runtimes or replaced page tokens.
 */
export function isPageCaptureSuppressed(pageId: string, runtimeId: string, pageToken?: object): boolean {
  for (const entry of suppressedEntries.values()) {
    if (entry.runtimeId !== runtimeId || entry.pageId !== pageId) continue;
    if (entry.pageToken === undefined || pageToken === undefined || entry.pageToken === pageToken) {
      return true;
    }
  }
  return false;
}

export function assertCaptureAllowed(pageId: string, scope?: CaptureSuppressionScope): void {
  if (isCaptureSuppressed(pageId, scope)) {
    throw new SensitiveInputError({ message: CAPTURE_SUPPRESSED });
  }
}

export function assertPageCaptureAllowed(pageId: string, runtimeId: string, pageToken?: object): void {
  if (isPageCaptureSuppressed(pageId, runtimeId, pageToken)) {
    throw new SensitiveInputError({ message: CAPTURE_SUPPRESSED });
  }
}

/** Tracing has no public "is active" query, so the trace tools record it here. */
export function markTracing(context: object, active: boolean): void {
  if (active) tracedContexts.add(context);
  else tracedContexts.delete(context);
}

export function isTracing(context: object | undefined): boolean {
  return context !== undefined && tracedContexts.has(context);
}

/** Debug-log arguments with every typed value replaced. */
export function redactInputValues(args: Record<string, unknown>): Record<string, unknown> {
  // Argument keys that can carry typed text; debug logs replace them.
  const inputValueKeys = new Set(['value', 'text', 'sensitiveValue']);
  return Object.fromEntries(
    Object.entries(args).map(([key, value]) => [key, inputValueKeys.has(key) ? '[redacted]' : value]),
  );
}

/**
 * Playwright: pins the element and its frame origin, resolves for that origin, rechecks the frame
 * right before typing, then hands the value to `input`. The handle never leaves this function.
 */
export async function inputPinned(
  locator: Locator,
  parts: readonly InputTemplatePart[],
  policy: SensitiveInputPolicy,
  timeout: number,
  input: (handle: ElementHandle, value: string) => Promise<void>,
): Promise<void> {
  const handle = await locator.elementHandle({ timeout });
  if (!handle) throw new SensitiveInputError({ message: 'Sensitive input target is unavailable' });
  try {
    const frame = await handle.ownerFrame();
    if (!frame) throw new SensitiveInputError({ message: 'Sensitive input target is unavailable' });
    const origin = sensitiveOrigin(frame.url());
    const value = await resolveInputTemplate(parts, policy, origin);
    const currentFrame = await handle.ownerFrame();
    if (frame.isDetached() || sensitiveOrigin(frame.url()) !== origin || currentFrame !== frame) {
      throw new SensitiveInputError({ message: 'Sensitive input target changed' });
    }
    if (policy.signal.aborted || policy.currentGeneration() !== policy.generation) {
      throw new SensitiveInputError({ message: 'Profile changed during sensitive input' });
    }
    await input(handle, value);
  } finally {
    await handle.dispose();
  }
}
