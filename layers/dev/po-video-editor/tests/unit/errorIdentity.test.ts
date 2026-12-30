import { describe, expect, it } from 'vitest';

import { VideoEditorError } from '../../src/dataTypes/VideoEditorError';

describe('po-video-editor error identity', () => {
  it('preserves tag, name, fields, instanceof, and JSON serialization on VideoEditorError', () => {
    const cause = new Error('boom');
    const err = new VideoEditorError({
      status: 409,
      message: 'assets/hero.png already exists with different content.',
      code: 'asset_conflict',
      suggestedName: 'hero-2.png',
      cause,
    });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(VideoEditorError);
    expect(err._tag).toBe('VideoEditorError');
    expect(err.name).toBe('VideoEditorError');
    expect(err.status).toBe(409);
    expect(err.message).toBe('assets/hero.png already exists with different content.');
    expect(err.code).toBe('asset_conflict');
    expect(err.suggestedName).toBe('hero-2.png');
    expect(err.cause).toBe(cause);

    const parsed = JSON.parse(JSON.stringify(err)) as Record<string, unknown>;
    expect(parsed._tag).toBe('VideoEditorError');
    expect(parsed.status).toBe(409);
    expect(parsed.message).toBe('assets/hero.png already exists with different content.');
    expect(parsed.code).toBe('asset_conflict');
    expect(parsed.suggestedName).toBe('hero-2.png');
  });
});
