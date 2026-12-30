import { describe, expect, it } from 'vitest';

import { BodyError } from '../../src/dataTypes/BodyError';
import { CanvasApiError } from '../../src/dataTypes/CanvasApiError';
import { CanvasDocumentError } from '../../src/dataTypes/CanvasDocumentError';
import { CanvasFileError } from '../../src/dataTypes/CanvasFileError';
import { CanvasMediaTooLarge, CanvasNativeApiError } from '../../src/dataTypes/canvasNativeApiErrors';

describe('po-infinite-canvas error identity', () => {
  it('BodyError preserves tag, name, message, status, and instanceof', () => {
    const err = new BodyError({ message: 'Too large.', status: 413 });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(BodyError);
    expect(err._tag).toBe('BodyError');
    expect(err.name).toBe('BodyError');
    expect(err.message).toBe('Too large.');
    expect(err.status).toBe(413);
  });

  it('CanvasApiError preserves tag, name, message, status, and instanceof', () => {
    const err = new CanvasApiError({ message: 'Conflict.', status: 409 });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(CanvasApiError);
    expect(err._tag).toBe('CanvasApiError');
    expect(err.name).toBe('CanvasApiError');
    expect(err.message).toBe('Conflict.');
    expect(err.status).toBe(409);
  });

  it('CanvasDocumentError preserves tag, name, message, status, and instanceof', () => {
    const err = new CanvasDocumentError({ message: 'Invalid board.', status: 400 });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(CanvasDocumentError);
    expect(err._tag).toBe('CanvasDocumentError');
    expect(err.name).toBe('CanvasDocumentError');
    expect(err.message).toBe('Invalid board.');
    expect(err.status).toBe(400);
  });

  it('CanvasFileError preserves tag, name, message, status, and instanceof', () => {
    const err = new CanvasFileError({ message: 'Not found.', status: 404 });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(CanvasFileError);
    expect(err._tag).toBe('CanvasFileError');
    expect(err.name).toBe('CanvasFileError');
    expect(err.message).toBe('Not found.');
    expect(err.status).toBe(404);
  });

  it('CanvasNativeApiError preserves tag, name, message, status, and instanceof', () => {
    const err = new CanvasNativeApiError({ message: 'Changed elsewhere.', status: 409 });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(CanvasNativeApiError);
    expect(err._tag).toBe('CanvasNativeApiError');
    expect(err.name).toBe('CanvasNativeApiError');
    expect(err.message).toBe('Changed elsewhere.');
    expect(err.status).toBe(409);
  });

  it('CanvasMediaTooLarge preserves tag, name, file, fixed message, and instanceof', () => {
    const file = {
      name: 'big.png',
      mimeType: 'image/png',
      size: 99_999_999,
      signal: new AbortController().signal,
      read: async () => new Uint8Array(),
    };
    const err = new CanvasMediaTooLarge({ file });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(CanvasMediaTooLarge);
    expect(err._tag).toBe('CanvasMediaTooLarge');
    expect(err.name).toBe('CanvasMediaTooLarge');
    expect(err.file).toBe(file);
    expect(err.message).toBe('This media is too large to preview.');
  });
});
