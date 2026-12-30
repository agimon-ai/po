import { describe, expect, it } from 'vitest';

import { DestinationTaken, TxAbort } from '../src/dataTypes/doFileSystemErrors';
import { SessionMutationError } from '../src/dataTypes/sessionObjectMutationErrors';
import { R2PutConflict, SpaceUploadError } from '../src/dataTypes/spaceUploadErrors';
import { PoWorkspaceCacheError } from '../src/dataTypes/workspaceCacheErrors';

describe('po-cloudflare Effect tagged error identity', () => {
  it('DestinationTaken preserves tag, name, target, message, instanceof, and JSON', () => {
    const err = new DestinationTaken({ target: '/a/b' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(DestinationTaken);
    expect(err._tag).toBe('DestinationTaken');
    expect(err.name).toBe('DestinationTaken');
    expect(err.target).toBe('/a/b');
    expect(err.message).toBe('/a/b already exists');
    expect(JSON.parse(JSON.stringify(err))).toEqual({
      _tag: 'DestinationTaken',
      target: '/a/b',
    });
  });

  it('TxAbort preserves tag, name, code, message, at, instanceof, and JSON', () => {
    const err = new TxAbort({ code: 'not_found', message: 'Checkout root does not exist', at: '/root' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(TxAbort);
    expect(err._tag).toBe('TxAbort');
    expect(err.name).toBe('TxAbort');
    expect(err.code).toBe('not_found');
    expect(err.message).toBe('Checkout root does not exist');
    expect(err.at).toBe('/root');
    expect(JSON.parse(JSON.stringify(err))).toMatchObject({
      _tag: 'TxAbort',
      code: 'not_found',
      message: 'Checkout root does not exist',
      at: '/root',
    });
  });

  it('SessionMutationError preserves tag, name, status, message, retryAfter, instanceof, and JSON', () => {
    const err = new SessionMutationError({ status: 503, message: 'Session artifact quota initializing' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(SessionMutationError);
    expect(err._tag).toBe('SessionMutationError');
    expect(err.name).toBe('SessionMutationError');
    expect(err.status).toBe(503);
    expect(err.message).toBe('Session artifact quota initializing');
    expect(err.retryAfter).toBe(1);
    expect(JSON.parse(JSON.stringify(err))).toMatchObject({
      _tag: 'SessionMutationError',
      status: 503,
      message: 'Session artifact quota initializing',
    });
  });

  it('SpaceUploadError and R2PutConflict preserve subclass chain, tags, names, fields, and JSON', () => {
    const parent = new SpaceUploadError({ status: 404, message: 'File not found' });
    expect(parent).toBeInstanceOf(Error);
    expect(parent).toBeInstanceOf(SpaceUploadError);
    expect(parent).not.toBeInstanceOf(R2PutConflict);
    expect(parent._tag).toBe('SpaceUploadError');
    expect(parent.name).toBe('SpaceUploadError');
    expect(parent.status).toBe(404);
    expect(parent.message).toBe('File not found');
    expect(JSON.parse(JSON.stringify(parent))).toMatchObject({
      _tag: 'SpaceUploadError',
      status: 404,
      message: 'File not found',
    });

    const child = new R2PutConflict({ status: 409, message: 'File changed' });
    expect(child).toBeInstanceOf(Error);
    expect(child).toBeInstanceOf(SpaceUploadError);
    expect(child).toBeInstanceOf(R2PutConflict);
    expect(child._tag).toBe('R2PutConflict');
    expect(child.name).toBe('R2PutConflict');
    expect(child.status).toBe(409);
    expect(child.message).toBe('File changed');
    expect(JSON.parse(JSON.stringify(child))).toMatchObject({
      _tag: 'R2PutConflict',
      status: 409,
      message: 'File changed',
    });
  });

  it('PoWorkspaceCacheError preserves tag, name, code, message, cause, instanceof, and JSON', () => {
    const cause = new Error('aborted');
    const err = new PoWorkspaceCacheError({
      code: 'aborted',
      message: 'Workspace cache operation aborted.',
      cause,
    });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(PoWorkspaceCacheError);
    expect(err._tag).toBe('PoWorkspaceCacheError');
    expect(err.name).toBe('PoWorkspaceCacheError');
    expect(err.code).toBe('aborted');
    expect(err.message).toBe('Workspace cache operation aborted.');
    expect(err.cause).toBe(cause);
    expect(JSON.parse(JSON.stringify(err))).toMatchObject({
      _tag: 'PoWorkspaceCacheError',
      code: 'aborted',
      message: 'Workspace cache operation aborted.',
    });
  });
});
