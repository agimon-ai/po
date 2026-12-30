import { describe, expect, it } from 'vitest';

import { hasAttachmentNotes, userMessageParts } from '../../src/web/lib/attachmentNotes';
import { attachmentPrompt } from '../../src/web/stores/composerSubmissionStore';

describe('userMessageParts context notes', () => {
  it('reads Referenced context items and the feedback Request ID out of the prose', () => {
    const body = 'Author document: docs/plan.md\nregionId: "r1"\n\nregionId: "r2"';
    const message = attachmentPrompt('Please address the attached feedback.\nRequest ID: req-9', [
      {
        id: 'c',
        kind: 'context',
        name: 'Plan notes',
        size: 1,
        content: body,
        source: 'author',
        contextId: 'x',
        contextKind: 'capture',
      },
    ] as never);
    const parts = userMessageParts(message, false);
    expect(parts.text).toBe('');
    expect(parts.contexts).toEqual([{ label: 'Plan notes', body, requestId: 'req-9' }]);
    expect(hasAttachmentNotes(parts)).toBe(true);
  });

  it('keeps a typed message without notes as is', () => {
    const parts = userMessageParts('Just words.\n\nMore words.', false);
    expect(parts).toMatchObject({ text: 'Just words.\n\nMore words.', contexts: [], texts: [], imageOnly: false });
    expect(hasAttachmentNotes(parts)).toBe(false);
  });

  it('flags the image-only placeholder', () => {
    const parts = userMessageParts('Please review the attached image.', true);
    expect(parts).toMatchObject({ text: '', imageOnly: true });
  });
});
