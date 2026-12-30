import { describe, expect, it } from 'vitest';

import { authorCaptureContext } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorCapture';
import { authorImageFeedbackDocument } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorImageFeedback';
import type { AuthorImageFeedbackTarget } from '../../src/types/imageFeedback';

const data = 'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mP8/x8AAwMCAO+aDioAAAAASUVORK5CYII=';
const target: AuthorImageFeedbackTarget = {
  id: 'call-1',
  sessionId: 'session-1',
  originalPath: '/home/po/generated_images/session-1/call-1.png',
  data,
  mimeType: 'image/png',
  sourceSha256: 'd42fe13532a337e1503736b60aca0474daa712be65f60b4184226fc6ddd9b09e',
};
const signal = () => new AbortController().signal;

describe('immutable image feedback', () => {
  it('adapts verified bytes without making the original path a media authority', async () => {
    const document = await authorImageFeedbackDocument(target, target.sessionId, signal());
    expect(document.mediaUrl).not.toContain(target.originalPath);
    expect(document.imageData).toBe(data);
    expect(document.imageArtifact?.originalPath).toBe(target.originalPath);
    expect(document.crop).toBeUndefined();
  });
  it('rejects cross-session, changed, malformed and non-PNG bytes', async () => {
    await expect(authorImageFeedbackDocument(target, 'another-session', signal())).rejects.toThrow('active session');
    await expect(
      authorImageFeedbackDocument({ ...target, sourceSha256: '0'.repeat(64) }, target.sessionId, signal()),
    ).rejects.toThrow('digest');
    await expect(authorImageFeedbackDocument({ ...target, data: '???' }, target.sessionId, signal())).rejects.toThrow(
      'invalid',
    );
    await expect(
      authorImageFeedbackDocument({ ...target, data: btoa('not png') }, target.sessionId, signal()),
    ).rejects.toThrow('PNG bytes');
  });
  it('rejects aborted work', async () => {
    const controller = new AbortController();
    controller.abort();
    await expect(authorImageFeedbackDocument(target, target.sessionId, controller.signal)).rejects.toThrow();
  });
  it('sends immutable refinement provenance in context content, not metadata alone', () => {
    const context = authorCaptureContext({
      version: 1,
      captureId: 'capture',
      capturedAt: 1,
      document: { path: 'image-artifact/call-1.png', kind: 'image', revision: 0, imageArtifact: target },
      regions: [],
    });
    expect(context.content).toContain(target.originalPath);
    expect(context.content).toContain(target.sourceSha256);
    expect(context.content).toContain(`referenced_image_paths: ${JSON.stringify([target.originalPath])}`);
    expect(context.content).toContain('preserve the original');
  });
});
