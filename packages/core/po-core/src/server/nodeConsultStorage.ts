import { defineDoc, type ConversationId, type EntryId, type Session } from '@agimon-ai/po-agent';
import { BACKGROUND_CONTEXT } from '@agimon-ai/po-contract/context';

import type { HeadlessHub } from './headlessHub';
import type { NodeConsultProvider } from './nodeConsult';
import { sessionParticipation } from './sessionParticipation';

type Receipt = Parameters<NodeConsultProvider['commit']>[2];
type Turn = Awaited<ReturnType<NodeConsultProvider['assistantTurns']>>[number];
const receipts = defineDoc({
  kind: 'po.consult.receipts',
  version: 1,
  scope: 'session',
  checkpointWhen: () => false,
  initial: () => ({ json: '[]' }),
});

export function bindNodeConsultStorage(hub: Pick<HeadlessHub, 'session'>) {
  return createNodeConsultStorage((id) => {
    const host = hub.session(id)?.host;
    if (!host || host.agentSession) return;
    const { runtime } = host;
    const binding = sessionParticipation(runtime);
    if (!binding || binding.sessionId !== id || runtime.sessionId !== id) return;
    const lane = runtime.lane;
    return {
      session: runtime.session,
      conversationId: lane.id,
      async assertWritable() {
        await binding.assertWritable();
        if (
          hub.session(id)?.host !== host ||
          host.runtime !== runtime ||
          host.agentSession ||
          runtime.lane !== lane ||
          sessionParticipation(runtime) !== binding
        )
          throw Error('Consult writer changed.');
      },
    };
  });
}

/** Borrow only the admitted main conversation's writer. Never open a second session or start a run. */
export function createNodeConsultStorage(
  resolve: (sessionId: string) =>
    | {
        session: Session;
        conversationId: ConversationId;
        assertWritable(): void | Promise<void>;
      }
    | undefined,
) {
  function requireWriter(id: string) {
    const writer = resolve(id);
    if (!writer) throw Error('Consult session unavailable.');
    return writer;
  }
  return {
    async read(sessionId: string, id: string): Promise<Receipt | undefined> {
      const doc = await requireWriter(sessionId).session.snapshot(receipts, BACKGROUND_CONTEXT);
      return (JSON.parse(doc?.json ?? '[]') as Receipt[]).find((item) => item.operationId === id);
    },
    async assistantTurns(sessionId: string, ids: readonly string[]): Promise<Turn[]> {
      const { session, conversationId } = requireWriter(sessionId);
      return session.commit(async (tx) => {
        const turns: Turn[] = [];
        for (const id of ids) {
          const key = Number(id) as EntryId;
          if (!Number.isSafeInteger(key) || key <= 0 || String(key) !== id) throw Error('Invalid turn.');
          const [entry] = (await tx.scanEntries({ conversationId, minEntryId: key, maxEntryId: key }, 1)).items;
          const message = entry?.model?.[0];
          if (entry?.kind !== 'pi.assistant' || message?.role !== 'assistant' || message.stopReason !== 'stop')
            throw Error('Unavailable assistant turn.');
          const text = message.content.flatMap((part) => (part.type === 'text' ? [part.text] : [])).join('');
          if (!text.trim()) throw Error('Empty assistant turn.');
          turns.push({ lane: 'assistant', id, text });
        }
        return turns;
      }, BACKGROUND_CONTEXT);
    },
    async transaction(
      sessionId: string,
      write: (tx: {
        receipt(id: string): Receipt | undefined;
        put(entry: Receipt): void;
        append(turn: Turn): void;
      }) => void,
    ) {
      const writer = requireWriter(sessionId);
      await writer.assertWritable();
      await writer.session.commit(async (tx) => {
        const doc = await tx.doc(receipts);
        const records = JSON.parse(doc.json) as Receipt[];
        let next: Receipt | undefined;
        let answer: Turn | undefined;
        write({
          receipt: (id) => records.find((item) => item.operationId === id),
          put(entry) {
            next = entry;
          },
          append(turn) {
            answer = turn;
          },
        });
        if (!next || (next.status === 'completed') !== !!answer || (answer && answer.id !== next.operationId))
          throw Error('Invalid consult publication.');
        const now = Date.now();
        doc.json = JSON.stringify([
          ...records.filter((item) => item.operationId !== next?.operationId && item.expiresAt > now),
          next,
        ]);
        if (answer)
          await tx.appendEntry(writer.conversationId, {
            kind: 'pi.assistant',
            model: [
              {
                role: 'assistant',
                content: [{ type: 'text', text: answer.text }],
                timestamp: now,
                api: 'consult',
                provider: 'consult',
                model: next.targetProfileId,
                stopReason: 'stop',
                usage: {
                  input: 0,
                  output: 0,
                  cacheRead: 0,
                  cacheWrite: 0,
                  totalTokens: 0,
                  cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0, total: 0 },
                },
              },
            ],
          });
        await writer.assertWritable();
      }, BACKGROUND_CONTEXT);
    },
  };
}
