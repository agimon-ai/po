import { describe, expect, it } from 'vitest';

import { userMessageParts } from '../../src/web/lib/attachmentNotes';
import { attachmentPrompt } from '../../src/web/stores/composerSubmissionStore';

const image = {
  id: 'i',
  kind: 'image' as const,
  name: 'Screenshot 2026-11-05 at 2.22.24 pm.png',
  size: 10,
  dataUrl: '',
  data: '',
  mimeType: 'image/png',
  path: '/tmp/po-attachments/s/1/Screenshot 2026-11-05 at 2.22.24 pm.png',
};
const pdf = {
  id: 'f',
  kind: 'file' as const,
  name: 'spec.pdf',
  size: 20480,
  mimeType: 'application/pdf',
  path: '/tmp/a/spec.pdf',
};
const notes = {
  id: 't',
  kind: 'text' as const,
  name: 'notes.md',
  size: 5,
  content: 'first\n\nsecond',
  path: '/tmp/a/notes.md',
};

describe('userMessageParts', () => {
  it('shows what the person wrote and keeps the agent-only notes out of the transcript', () => {
    const message = attachmentPrompt('Make the vault page.\n\nMockup first.', [notes, pdf, image]);
    expect(message).toContain('is also saved at');
    expect(userMessageParts(message, true)).toEqual({
      text: 'Make the vault page.\n\nMockup first.',
      files: [{ name: 'spec.pdf', mimeType: 'application/pdf', size: 20480, path: '/tmp/a/spec.pdf' }],
      // An inline text file becomes its own card, keeping a body that has blank lines.
      texts: [{ name: 'notes.md', content: 'first\n\nsecond', path: '/tmp/a/notes.md' }],
      contexts: [],
      savedImages: [{ name: image.name, path: image.path }],
      imageOnly: false,
    });
  });

  it('drops the stand-in sentence of an image-only message, but not words the person typed', () => {
    expect(userMessageParts(attachmentPrompt('', [image]), true).text).toBe('');
    expect(userMessageParts('Please review the attached image.', false).text).toBe('Please review the attached image.');
    expect(userMessageParts('Mention "x" is also saved at home inline.', false).text).toBe(
      'Mention "x" is also saved at home inline.',
    );
  });
});
