import { BACKGROUND_CONTEXT as ctx } from '@agimon-ai/po-contract/context';
import type { SystemMessage } from '@earendil-works/pi-ai';
import { getCurrentTools } from '@earendil-works/pi-ai/utils/transcript';
import { expect, it } from 'vitest';

import { Harness, MemoryStorage, createRegistry, type Conversation } from '../src/exports';
import { replaySections } from '../src/services/harness/prompt';

const tool = (name: string, description = name) => ({
  name,
  description,
  parameters: { type: 'object', properties: {} },
});
const patch = (changes: Partial<SystemMessage>): SystemMessage => ({
  role: 'system',
  content: '',
  timestamp: 1,
  ...changes,
});

async function checkOrder(conversation: Conversation) {
  const { messages } = await conversation.context(ctx);
  const order = await conversation.transcriptOrder(ctx);
  expect(order).toEqual({ shownOrder: [...replaySections(messages).keys()], offered: getCurrentTools(messages) });
  return order;
}

it('matches full replay across fork pages, deletion, reinsertion, edits and reattaching a compacted child', async () => {
  const harness = await Harness.open(
    new MemoryStorage(),
    {
      models: () => {
        throw new Error('Unexpected model access');
      },
      registry: createRegistry(),
    },
    ctx,
  );
  try {
    const root = await harness.root(ctx);
    await checkOrder(root);
    const first = await root.commit(
      (tx) =>
        tx.appendEntry(root.id, {
          kind: 'test',
          model: [patch({ sections: { a: '1', b: '2', c: '3' }, toolsAdded: [tool('a'), tool('b'), tool('c')] })],
        }),
      ctx,
    );
    const child = await root.fork(first.id, { ownership: { kind: 'ownerless' } }, ctx);
    await root.commit(
      (tx) => tx.appendEntry(root.id, { kind: 'test', model: [patch({ sections: { parent: 'only' } })] }),
      ctx,
    );
    const target = await child.commit(async (tx) => {
      const target = await tx.appendEntry(child.id, { kind: 'test', model: [patch({ sections: { drop: 'this' } })] });
      for (let i = 0; i < 260; i++)
        await tx.appendEntry(child.id, { kind: 'test', model: [{ role: 'user', timestamp: i, content: 'history' }] });
      await tx.appendEntry(child.id, {
        kind: 'test',
        model: [
          patch({ sections: { a: null, c: null }, toolsRemoved: [{ name: 'a' }, { name: 'c' }] }),
          patch({ sections: { a: 'again', b: 'changed' }, toolsAdded: [tool('a'), tool('b', 'changed')] }),
        ],
      });
      return target;
    }, ctx);
    expect((await checkOrder(child)).shownOrder).toEqual(['b', 'drop', 'a']);
    await child.commit(async (tx) => {
      await tx.appendEntry(child.id, {
        kind: 'test',
        head: first.id,
        model: [patch({ sections: { old: 'head' } })],
        edits: [{ target: target.id, action: 'omit' }],
      });
      await tx.appendEntry(child.id, {
        kind: 'test',
        head: first.id,
        model: [patch({ sections: { head: 'latest' } })],
      });
    }, ctx);
    expect((await checkOrder(child)).shownOrder).toEqual(['head', 'b', 'a']);
    await child.commit(
      (tx) =>
        tx.appendEntry(child.id, {
          kind: 'test',
          edits: [{ target: target.id, action: 'replace', messages: [patch({ sections: { replacement: 'yes' } })] }],
          model: [patch({ toolsRemoved: [{ name: 'b' }], toolsAdded: [tool('b', 'new')] })],
        }),
      ctx,
    );
    const reattached = await harness.conversation(child.id, ctx);
    expect(await checkOrder(reattached!)).toEqual({
      shownOrder: ['head', 'b', 'replacement', 'a'],
      offered: [tool('a'), tool('b', 'new')],
    });
  } finally {
    await harness.close(ctx);
  }
});
