import { describe, expect, it } from 'vitest';

import { ChatgptImageError } from '../../src/dataTypes/chatgptImageErrors';
import { ImageArtifactError } from '../../src/dataTypes/imageArtifactErrors';
import { ImageIoError } from '../../src/dataTypes/imageIoErrors';

describe('po-image-gen tagged errors', () => {
  it('preserves ChatgptImageError identity, message, and cause', () => {
    const cause = new Error('boom');
    const error = new ChatgptImageError({ message: 'Image request failed', cause });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(ChatgptImageError);
    expect(error._tag).toBe('ChatgptImageError');
    expect(error.name).toBe('ChatgptImageError');
    expect(error.message).toBe('Image request failed');
    expect(error.cause).toBe(cause);
  });

  it('preserves ImageArtifactError identity and message', () => {
    const error = new ImageArtifactError({ message: 'Image not found.' });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(ImageArtifactError);
    expect(error._tag).toBe('ImageArtifactError');
    expect(error.name).toBe('ImageArtifactError');
    expect(error.message).toBe('Image not found.');
  });

  it('preserves ImageIoError identity, cause, and derived errno code', () => {
    const cause = Object.assign(new Error('missing'), { code: 'ENOENT' });
    const error = new ImageIoError({ message: 'missing', cause });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(ImageIoError);
    expect(error._tag).toBe('ImageIoError');
    expect(error.name).toBe('ImageIoError');
    expect(error.message).toBe('missing');
    expect(error.cause).toBe(cause);
    expect(error.code).toBe('ENOENT');

    const plain = new ImageIoError({ message: 'cancelled' });
    expect(plain.code).toBeUndefined();
  });
});
