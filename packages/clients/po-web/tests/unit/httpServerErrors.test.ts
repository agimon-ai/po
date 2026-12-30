import { describe, expect, it } from 'vitest';

import { BodyBusyError, BodyTooLargeError } from '../../src/dataTypes/httpServerErrors';

describe('po-web HTTP server Effect tagged error identity', () => {
  it('BodyTooLargeError preserves tag, name, message, instanceof, and JSON', () => {
    const err = new BodyTooLargeError({ message: 'The request body is too large.' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(BodyTooLargeError);
    expect(err._tag).toBe('BodyTooLargeError');
    expect(err.name).toBe('BodyTooLargeError');
    expect(err.message).toBe('The request body is too large.');
    expect(JSON.parse(JSON.stringify(err))).toMatchObject({
      _tag: 'BodyTooLargeError',
      message: 'The request body is too large.',
    });
  });

  it('BodyBusyError preserves tag, name, message, instanceof, and JSON', () => {
    const err = new BodyBusyError({ message: 'Request body capacity exhausted.' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(BodyBusyError);
    expect(err._tag).toBe('BodyBusyError');
    expect(err.name).toBe('BodyBusyError');
    expect(err.message).toBe('Request body capacity exhausted.');
    expect(JSON.parse(JSON.stringify(err))).toMatchObject({
      _tag: 'BodyBusyError',
      message: 'Request body capacity exhausted.',
    });
  });
});
