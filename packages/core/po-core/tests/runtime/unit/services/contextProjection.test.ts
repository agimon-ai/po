import {
  type ConversationId,
  createRegistry,
  defineExtension,
  defineTask,
  type EntryId,
  Harness,
  type JsonValue,
  MemoryStorage,
} from '@agimon-ai/po-agent';
// Characterizes the patched pi-durable 1.8.0 context read (patches/@earendil-works__pi-durable@1.10.0.patch): model
// context keeps a model-less entry's identity but not its `data`, while `runtime.entry()` still reads the full entry.
// po-agent must keep this behaviour (Storage `projection: 'context'`).
import { BACKGROUND_CONTEXT as context } from '@agimon-ai/po-contract/context';
import { createModels } from '@earendil-works/pi-ai';
import { describe, expect, it } from 'vitest';

type Observed = { readonly contextEntries: JsonValue; readonly messages: number; readonly entry: JsonValue };

const Reader = defineTask<{ conversation: number; note: number }, { phase: 'run' }, Observed>({
  name: 'test.contextProjection.reader',
  version: 1,
  initial: () => ({ phase: 'run' }),
  phases: {
    run: async (task, runtime, ctx) => {
      const view = await runtime.context(task.input.conversation as ConversationId, ctx);
      const entry = await runtime.entry(task.input.note as EntryId, ctx);
      const observed: Observed = {
        contextEntries: JSON.parse(JSON.stringify(view.entries)),
        messages: view.messages.length,
        entry: JSON.parse(JSON.stringify(entry ?? null)),
      };
      await runtime.commit(() => ({ status: 'terminal', outcome: { status: 'completed', result: observed } }), ctx);
    },
  },
  abort: async (_task, runtime, ctx) =>
    runtime.commit(() => ({ status: 'terminal', outcome: { status: 'aborted' } }), ctx),
});

describe('context projection', () => {
  it('omits data of model-less entries from model context but keeps it for entry reads', async () => {
    const registry = createRegistry();
    registry.install(defineExtension({ name: 'tasks', tasks: [Reader] }));
    const harness = await Harness.open(new MemoryStorage(), { models: createModels(), registry }, context);
    try {
      const root = await harness.root(context);
      const ids = await root.commit(async (tx) => {
        const user = await tx.appendEntry(root.id, {
          kind: 'message',
          model: [{ role: 'user', content: 'hello', timestamp: 1 }],
          data: { shown: true },
        });
        const note = await tx.appendEntry(root.id, { kind: 'po.note', data: { large: 'payload' } });
        const bare = await tx.appendEntry(root.id, { kind: 'po.marker' });
        return { user: user.id, note: note.id, bare: bare.id };
      }, context);
      const task = await root.commit(
        (tx) =>
          tx.createTask(Reader, { conversation: root.id, note: ids.note }, { ownership: { kind: 'conversation' } }),
        context,
      );
      harness.resume();
      const receipt = await harness.waitForTask(task, context);
      expect(receipt.state.outcome).toEqual({
        status: 'completed',
        result: {
          contextEntries: [
            {
              kind: 'message',
              model: [{ role: 'user', content: 'hello', timestamp: 1 }],
              data: { shown: true },
              id: ids.user,
              conversationId: root.id,
            },
            { kind: 'po.note', id: ids.note, conversationId: root.id },
            { kind: 'po.marker', id: ids.bare, conversationId: root.id },
          ],
          messages: 1,
          entry: { kind: 'po.note', data: { large: 'payload' }, id: ids.note, conversationId: root.id },
        },
      });
    } finally {
      await harness.close(context);
    }
  });
});
