import type { PoHeadlessExecutionContext, PoHeadlessHook } from '@agimon-ai/po-core/headless';

import { parseAuthorCaptureText, type AuthorLedgerCapture } from '../../schemas/captureLedger';
import type { AuthorFeedbackLedger } from './type';

export const AUTHOR_OPEN_ANNOTATIONS_MESSAGE_TYPE = 'po-author/open-annotations';
const MAX_CAPTURES = 200;

/** Short stable digest for ids and request deduplication; not a security boundary. */
function digest(value: string): string {
  let hash = 0x811c9dc5;
  for (let index = 0; index < value.length; index += 1) {
    hash ^= value.charCodeAt(index);
    hash = Math.imul(hash, 0x01000193) >>> 0;
  }
  return hash.toString(16).padStart(8, '0');
}

const copy = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;

export function createAuthorFeedbackLedger(now: () => number = Date.now): AuthorFeedbackLedger {
  const captures = new Map<string, AuthorLedgerCapture>();
  const listeners = new Set<() => void>();
  const notify = () => {
    for (const listener of listeners) listener();
  };
  const ledger: AuthorFeedbackLedger = {
    observe(text) {
      const added: string[] = [];
      for (const parsed of parseAuthorCaptureText(text)) {
        const captureId = `cap-${digest(`${parsed.path}\n${parsed.annotations.map((entry) => entry.regionId).join('\n')}`)}`;
        // A message seen again (a retry or a replay) keeps the status already recorded.
        if (captures.has(captureId)) continue;
        captures.set(captureId, {
          captureId,
          path: parsed.path,
          ...(parsed.alias === undefined ? {} : { alias: parsed.alias }),
          receivedAt: now(),
          annotations: parsed.annotations.map((entry) => ({ ...entry, status: 'open' })),
        });
        added.push(captureId);
      }
      while (captures.size > MAX_CAPTURES) captures.delete(captures.keys().next().value!);
      if (added.length) notify();
      return added;
    },
    pending() {
      const pending = [...captures.values()].flatMap(({ annotations, ...capture }) => {
        const open = annotations
          .filter((entry) => entry.status === 'open')
          .map(({ regionId, ordinal, comment }) => ({ regionId, ordinal, comment }));
        return open.length ? [{ ...capture, open }] : [];
      });
      return copy({ openCount: pending.reduce((count, entry) => count + entry.open.length, 0), captures: pending });
    },
    resolve({ captureId, resolutions }) {
      const capture = captures.get(captureId);
      if (capture === undefined) throw new Error(`Unknown captureId ${captureId}; call pendingAnnotations() first.`);
      const byId = new Map(capture.annotations.map((entry) => [entry.regionId, entry]));
      const unknown = resolutions.filter((entry) => !byId.has(entry.regionId)).map((entry) => entry.regionId);
      if (unknown.length) throw new Error(`Capture ${captureId} has no region ${unknown.join(', ')}.`);
      const at = now();
      for (const resolution of resolutions) {
        const entry = byId.get(resolution.regionId)!;
        entry.status = resolution.status;
        entry.note = resolution.note;
        entry.resolvedAt = at;
        if (resolution.evidenceRef === undefined) delete entry.evidenceRef;
        else entry.evidenceRef = resolution.evidenceRef;
      }
      notify();
      return {
        captureId,
        resolved: resolutions.length,
        remaining: capture.annotations.filter((entry) => entry.status === 'open').map((entry) => entry.regionId),
      };
    },
    snapshot: () => copy([...captures.values()]),
    openRegionIds: () =>
      [...captures.values()].flatMap((capture) =>
        capture.annotations.filter((entry) => entry.status === 'open').map((entry) => entry.regionId),
      ),
    subscribe(listener) {
      listeners.add(listener);
      return () => listeners.delete(listener);
    },
  };
  return ledger;
}

/** The text of a person message as a `message_end` hook sees it, or undefined for any other role. */
function userText(event: unknown): string | undefined {
  if (typeof event !== 'object' || event === null || !('message' in event)) return undefined;
  const message: unknown = event.message;
  if (typeof message !== 'object' || message === null || !('role' in message) || message.role !== 'user')
    return undefined;
  const content: unknown = 'content' in message ? message.content : undefined;
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return undefined;
  return content
    .flatMap((part: unknown) =>
      typeof part === 'object' && part !== null && 'type' in part && part.type === 'text' && 'text' in part
        ? [String(part.text)]
        : [],
    )
    .join('\n');
}

/**
 * Hooks that feed the ledger from person messages and, when the agent settles with open annotations, warn once
 * per distinct open set so no annotation is dropped silently.
 */
export function authorFeedbackLedgerHooks(
  ledger: AuthorFeedbackLedger,
): [PoHeadlessHook<'message_end'>, PoHeadlessHook<'agent_settled'>] {
  let warned = '';
  return [
    {
      name: 'author-ledger-record-captures',
      description: 'Record the annotations in Author captures the person sends.',
      event: 'message_end',
      handle: (event) => {
        const text = userText(event);
        if (text) ledger.observe(text);
      },
    },
    {
      name: 'author-ledger-warn-open-annotations',
      description: 'Warn when the agent settles while Author annotations are still open.',
      event: 'agent_settled',
      handle: async (_event, execution: PoHeadlessExecutionContext) => {
        const pending = ledger.pending();
        const key = pending.captures
          .map((capture) => `${capture.captureId}:${capture.open.map((entry) => entry.regionId).join(',')}`)
          .join('|');
        if (!key) {
          warned = '';
          return;
        }
        if (key === warned) return;
        warned = key;
        const lines = pending.captures.map(
          (capture) =>
            `- ${capture.captureId} ${capture.path}: regionIds ${capture.open.map((entry) => JSON.stringify(entry.regionId)).join(', ')}`,
        );
        await execution.session.admitMessage?.(
          {
            type: AUTHOR_OPEN_ANNOTATIONS_MESSAGE_TYPE,
            text: [
              `${pending.openCount} Author annotation${pending.openCount === 1 ? ' is' : 's are'} still open. Address each one, then record it with webmcp.resolveAnnotations({ captureId, resolutions }) as addressed, unclear or impossible with a note:`,
              ...lines,
            ].join('\n'),
            display: true,
            details: pending,
          },
          'followUp',
          `po-author/open-annotations/${digest(key)}`,
        );
      },
    },
  ];
}
