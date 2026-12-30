import type { PoPosition, PoPositionInboxNotify, PoPositionInboxSource } from '@agimon-ai/po-core/hubChannel';

import type { PositionInbox, PositionInboxEntry, PositionInboxOptions } from './type';

interface Attachment {
  readonly notify: PoPositionInboxNotify;
  /** Notices this binding already handed over. The session itself dedupes across restarts by request ID. */
  readonly sent: Set<string>;
  running: boolean;
  again: boolean;
  closed: boolean;
}

/**
 * Sources keep the durable records. This only asks them, at delivery time, what the current holder of a position must
 * handle, so a changed chart or a replaced holder never receives another position's item.
 */
export function createPositionInbox(options: PositionInboxOptions): PositionInbox {
  const sources = new Set<PoPositionInboxSource>();
  const attachments = new Map<string, Attachment>();
  const running = new Set<Promise<void>>();

  const collect = async (position: PoPosition) => {
    const entries: PositionInboxEntry[] = [];
    const unavailable: string[] = [];
    for (const source of sources) {
      try {
        for (const item of await source.openFor(position)) entries.push({ source, item });
      } catch (error) {
        // An unreadable source is reported, never shown as an empty inbox.
        unavailable.push(source.id);
        options.onError(error);
      }
    }
    return { entries, unavailable };
  };

  const deliver = async (sessionId: string, attachment: Attachment) => {
    const caller = { sessionId, main: true };
    const check = options.verifyCaller(caller);
    if (!check.ok) return;
    const { entries } = await collect(check.position);
    for (const { source, item } of entries) {
      const { id, tenure, title } = check.position;
      const requestId = ['position-inbox', source.id, item.id, item.revision, id, tenure].join(':');
      if (attachment.closed) return;
      if (attachment.sent.has(requestId)) continue;
      // Recheck before each notice: the holder may have changed while a source was being read.
      const now = options.verifyCaller(caller);
      if (!now.ok || now.position.id !== id || now.position.tenure !== tenure) return;
      await attachment.notify({ requestId, kind: item.kind, positionId: id, positionTitle: title });
      attachment.sent.add(requestId);
    }
  };

  const poke = (sessionId: string, attachment: Attachment) => {
    if (attachment.closed) return;
    if (attachment.running) {
      attachment.again = true;
      return;
    }
    attachment.running = true;
    const work = deliver(sessionId, attachment)
      .catch(options.onError)
      .finally(() => {
        attachment.running = false;
        running.delete(work);
        if (!attachment.again) return;
        attachment.again = false;
        poke(sessionId, attachment);
      });
    running.add(work);
  };
  const refresh = () => {
    for (const [sessionId, attachment] of attachments) poke(sessionId, attachment);
  };

  return {
    refresh,
    async inbox(caller) {
      const before = options.verifyCaller(caller);
      if (!before.ok) return before;
      const { entries, unavailable } = await collect(before.position);
      const after = options.verifyCaller(caller);
      if (!after.ok) return after;
      if (after.position.id !== before.position.id || after.position.tenure !== before.position.tenure)
        return { ok: false, reason: 'tenure-ended' };
      return {
        ok: true,
        position: after.position,
        items: entries.map(({ source, item }) => ({ ...item, source: source.id })),
        unavailable,
      };
    },
    registerInboxSource(source) {
      if ([...sources].some((known) => known.id === source.id))
        throw new Error(`Position inbox source '${source.id}' is already registered.`);
      sources.add(source);
      refresh();
      return {
        changed: refresh,
        dispose() {
          sources.delete(source);
        },
      };
    },
    attachInbox(sessionId, notify) {
      const attachment: Attachment = { notify, sent: new Set(), running: false, again: false, closed: false };
      const previous = attachments.get(sessionId);
      if (previous) previous.closed = true;
      attachments.set(sessionId, attachment);
      poke(sessionId, attachment);
      return () => {
        attachment.closed = true;
        if (attachments.get(sessionId) === attachment) attachments.delete(sessionId);
      };
    },
    async close() {
      for (const attachment of attachments.values()) attachment.closed = true;
      attachments.clear();
      sources.clear();
      await Promise.all(running);
    },
  };
}
