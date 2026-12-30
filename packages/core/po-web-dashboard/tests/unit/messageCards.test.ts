import { describe, expect, it } from 'vitest';

import { messageCards } from '../../src/web/lib/messageCards';
import { attachmentPrompt } from '../../src/web/stores/composerSubmissionStore';

describe('messageCards', () => {
  it('stacks a person message: images, files, pasted text, mentions, then context notes', () => {
    const text = attachmentPrompt('See @src/app.ts and @artifact:report.pdf', [
      { id: 'f', kind: 'file', name: 'spec.pdf', size: 3, mimeType: 'application/pdf', path: '/tmp/spec.pdf' },
      { id: 't', kind: 'text', name: 'paste.txt', size: 2, content: 'hello' },
      { id: 'c', kind: 'context', name: 'Tab', size: 1, content: 'ctx', source: 's', contextId: 'i', contextKind: 'k' },
    ] as never);
    const result = messageCards({ kind: 'user', text, images: [{ data: 'AA', mimeType: 'image/png' }] });
    expect(result.text).toBe('See @src/app.ts and @artifact:report.pdf');
    expect(result.cards.map((card) => card.kind)).toEqual(['image', 'file', 'text', 'mention', 'mention', 'context']);
    expect(result.cards[3]).toMatchObject({ scheme: 'file', path: 'src/app.ts' });
    expect(result.cards[4]).toMatchObject({ scheme: 'artifact', path: 'report.pdf', media: 'pdf' });
  });

  it('shows a goal objective without the marker the agent reads', () => {
    expect(messageCards({ kind: 'user', text: '[goal]\nShip the feature' }).text).toBe('Ship the feature');
    expect(messageCards({ kind: 'user', text: 'Explain [goal]\nmarkers' }).text).toBe('Explain [goal]\nmarkers');
  });

  it('gives an assistant message only explicit artifact and space references, once each', () => {
    const result = messageCards({
      kind: 'assistant',
      text: 'Wrote @artifact:a.png, see @space:notes.md and @src/x.ts. Again @artifact:a.png.',
    });
    expect(result.cards.map((card) => (card.kind === 'mention' ? card.reference : card.kind))).toEqual([
      'artifact:a.png',
      'space:notes.md',
    ]);
  });

  it('skips folders and returns no cards for plain prose', () => {
    expect(messageCards({ kind: 'user', text: 'Look in @src/' }).cards).toEqual([]);
    expect(messageCards({ kind: 'assistant', text: 'Hello' }).cards).toEqual([]);
  });
});
