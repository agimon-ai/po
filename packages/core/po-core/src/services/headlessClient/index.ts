import { Deferred, Effect } from 'effect';

import type { PoBoundaryFailure } from '../../dataTypes/effectBoundaryErrors';
import {
  createPoNotificationEntryData,
  normalizePoNotificationRequest,
  PO_NOTIFICATION_ENTRY_TYPE,
} from '../../exports/notification';
import { parsePoApprovalPrompt } from '../../schemas/approval';
import { poBoundaryFailure, runPoBoundaryPromise } from '../../schemas/effectBoundary';
import type { PoNotificationRequest } from '../../schemas/notification';
import type {
  HeadlessClientBridge,
  HeadlessClientOptions,
  PendingClientRequest,
} from '../../types/server/headlessClient';

/** Explicit client interactions over the existing browser dialog protocol. */
export function createHeadlessClient(options: HeadlessClientOptions): HeadlessClientBridge {
  const pending = new Map<string, PendingClientRequest>();
  const statuses = new Map<string, string | undefined>();
  // ponytail: at most 64 live handoffs, consumed once or expired after 30s; slower delivery falls back to
  // rendered copy. Durable per-device localization would require a delivery outbox instead.
  const deliveries = new Map<string, { localization: PoNotificationRequest['localization']; expiresAt: number }>();
  const forgetDelivery = (key: string) => {
    deliveries.delete(key);
  };
  const pruneDeliveries = () => {
    for (const [key, value] of deliveries) if (value.expiresAt <= Date.now()) forgetDelivery(key);
  };
  const refKey = (ref: NonNullable<PoNotificationRequest['ref']>) => JSON.stringify([ref.kind, ref.id]);
  let disposed = false;
  const advance = (): void => pending.values().next().value?.start();

  return {
    takeNotificationLocalization(ref) {
      pruneDeliveries();
      const key = refKey(ref);
      const value = deliveries.get(key)?.localization;
      forgetDelivery(key);
      return value === undefined ? undefined : structuredClone(value);
    },
    client: {
      async notify(request) {
        // Detached callbacks can outlive their session. A closed client has no recipient.
        if (disposed) return;
        const normalized = normalizePoNotificationRequest(request);
        const data = createPoNotificationEntryData(normalized);
        if (!data) throw new Error('Invalid notification request');
        pruneDeliveries();
        const key = data.ref === undefined ? undefined : refKey(data.ref);
        let delivery = key === undefined ? undefined : deliveries.get(key);
        if (delivery) {
          // Concurrent reuse of a reference is ambiguous: both notices keep their rendered fallback.
          delivery.localization = undefined;
        } else if (key !== undefined && deliveries.size < 64) {
          delivery = { localization: normalized?.localization, expiresAt: Date.now() + 30_000 };
          deliveries.set(key, delivery);
        }
        try {
          await options.appendCustomEntry(PO_NOTIFICATION_ENTRY_TYPE, data);
        } catch (error) {
          if (key !== undefined && deliveries.get(key) === delivery) forgetDelivery(key);
          if (disposed) return;
          // Callers fire notify without awaiting, often to report a journal failure. A rejection here
          // would crash the session server, so a refused append still reaches the browser live.
          options.emitFrame({
            type: 'error',
            code: 'notification_undelivered',
            error: `${data.body} (not saved to history: ${error instanceof Error ? error.message : String(error)})`,
          });
        }
      },
      setStatus(source, text) {
        // Packages clear their status while they unwind, which is after their session shut down. A
        // throw here used to abort that teardown and leak everything after it.
        if (disposed) return;
        // Pollers republish unchanged text; every frame bumps the session's hub row for all clients.
        if (statuses.has(source) && statuses.get(source) === text) return;
        statuses.set(source, text);
        options.emitFrame({ type: 'extension_ui_request', method: 'setStatus', statusKey: source, statusText: text });
      },
      appendComposerText(text) {
        if (disposed) throw new Error('Headless client is closed');
        options.emitFrame({
          type: 'extension_ui_request',
          method: 'append_composer_text',
          id: crypto.randomUUID(),
          text,
        });
      },
      pendingFeedback() {
        return pending.values().next().value?.feedback();
      },
      answerFeedback(id, value) {
        const current = pending.values().next().value;
        if (current?.feedback()?.id !== id) return false;
        current.respond({ value });
        return true;
      },
      pendingApproval() {
        return parsePoApprovalPrompt(pending.values().next().value?.approval());
      },
      answerApproval(id, decision, channel) {
        const current = pending.values().next().value;
        const approval = current?.approval();
        if (
          !current ||
          !approval ||
          approval.id !== id ||
          (decision !== 'approved' && decision !== 'denied') ||
          (channel !== 'app' && channel !== 'voice') ||
          (channel === 'voice' && approval.requirement !== 'ask')
        )
          return false;
        current.respond({ value: decision === 'approved' ? 'Approve' : 'Deny' });
        return true;
      },
      request(request, signal) {
        if (disposed) return Promise.reject(new Error('Headless client is closed'));
        if (signal?.aborted) return Promise.resolve(undefined);
        if (!['confirm', 'select', 'input'].includes(request.kind)) {
          return Promise.reject(new Error('Unsupported headless client request'));
        }
        const labels = request.options?.map((option) => option.label);
        // Parallel to labels, so a client that reads only `options` keeps working.
        const descriptions = request.options?.some((option) => option.description)
          ? request.options.map((option) => option.description ?? '')
          : undefined;
        const icons = request.options?.some((option) => option.icon)
          ? request.options.map((option) => option.icon ?? '')
          : undefined;
        if (labels && new Set(labels).size !== labels.length) {
          return Promise.reject(new Error('Select option labels must be unique'));
        }
        const approval = request.approval === undefined ? undefined : parsePoApprovalPrompt(request.approval);
        if (request.approval !== undefined && (approval === undefined || request.kind !== 'select')) {
          return Promise.reject(new Error('Invalid approval request'));
        }
        const id = `headless-ui:${crypto.randomUUID()}`;
        const deferred = Deferred.makeUnsafe<unknown, PoBoundaryFailure>();
        let started = false;
        const finish = (outcome: { value: unknown } | { error: unknown }): void => {
          if (!pending.delete(id)) return;
          signal?.removeEventListener('abort', abort);
          try {
            if (started) options.emitFrame({ type: 'extension_ui_answered', id });
            if ('error' in outcome) Deferred.doneUnsafe(deferred, Effect.fail(poBoundaryFailure(outcome.error)));
            else Deferred.doneUnsafe(deferred, Effect.succeed(outcome.value));
          } catch (error) {
            Deferred.doneUnsafe(deferred, Effect.fail(poBoundaryFailure(error)));
          } finally {
            advance();
          }
        };
        const abort = (): void => finish({ value: undefined });
        const frame = {
          type: 'extension_ui_request',
          id,
          method: request.kind === 'input' && request.multiline ? 'editor' : request.kind,
          title: request.title,
          message: request.message,
          purpose: request.purpose,
          options: labels,
          ...(descriptions === undefined ? {} : { descriptions }),
          ...(icons === undefined ? {} : { icons }),
          placeholder: request.message,
          prefill: request.initialValue,
          ...(approval === undefined ? {} : { approval }),
        };
        pending.set(id, {
          feedback() {
            if (!started || approval !== undefined || request.purpose !== 'feedback' || request.kind === 'confirm')
              return undefined;
            return {
              id,
              kind: request.kind,
              title: request.title,
              ...(request.message === undefined ? {} : { message: request.message }),
              ...(labels === undefined ? {} : { labels: [...labels] }),
            };
          },
          approval: () => (started ? approval : undefined),
          isStarted: () => started,
          replay(listener) {
            if (started) listener(frame);
          },
          start() {
            if (started || disposed) return;
            started = true;
            try {
              options.emitFrame(frame);
            } catch (error) {
              finish({ error });
            }
          },
          respond(frame) {
            if (!started) return;
            if (frame.cancelled === true) return finish({ value: undefined });
            if (request.kind === 'confirm') {
              if (typeof frame.confirmed === 'boolean') finish({ value: frame.confirmed });
            } else if (typeof frame.value === 'string') {
              // Rich questionnaire clients return an encoded whole-answer envelope here.
              const selected = request.options?.find((option) => option.label === frame.value);
              finish({ value: selected?.value ?? frame.value });
            }
          },
          close: () => finish({ error: new Error('Headless client is closed') }),
        });
        signal?.addEventListener('abort', abort, { once: true });
        advance();
        return runPoBoundaryPromise(Deferred.await(deferred));
      },
    },
    receive(frame) {
      if (frame.type !== 'extension_ui_response') return false;
      const current = typeof frame.id === 'string' ? pending.get(frame.id) : undefined;
      if (!current?.isStarted()) return false;
      current.respond(frame);
      return true;
    },
    replay(listener) {
      for (const [statusKey, statusText] of statuses) {
        listener({ type: 'extension_ui_request', method: 'setStatus', statusKey, statusText });
      }
      // Only the current request is replayed, not answered or queued dialogs.
      pending.values().next().value?.replay(listener);
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      statuses.clear();
      deliveries.clear();
      for (const request of pending.values()) request.close();
    },
  };
}
