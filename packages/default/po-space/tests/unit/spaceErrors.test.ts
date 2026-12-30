import { ArtifactAccessError } from '@agimon-ai/po-artifact/artifactFiles';
import { describe, expect, it } from 'vitest';

import { SpaceApiError, SpaceDenied } from '../../src/dataTypes/spaceApiErrors';
import { SpaceWriteError } from '../../src/dataTypes/spaceWriteErrors';

describe('po-space tagged errors', () => {
  it('preserves SpaceApiError identity and fields', () => {
    const error = new SpaceApiError({ message: 'Conflict', status: 409, code: 'conflict' });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(SpaceApiError);
    expect(error).not.toBeInstanceOf(SpaceDenied);
    expect(error._tag).toBe('SpaceApiError');
    expect(error.name).toBe('SpaceApiError');
    expect(error.status).toBe(409);
    expect(error.code).toBe('conflict');
    expect(error.message).toBe('Conflict');
  });

  it('preserves SpaceDenied subclass chain under SpaceApiError', () => {
    const error = new SpaceDenied({ message: 'Denied' });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(SpaceApiError);
    expect(error).toBeInstanceOf(SpaceDenied);
    expect(error._tag).toBe('SpaceDenied');
    expect(error.name).toBe('SpaceDenied');
    expect(error.status).toBe(403);
    expect(error.code).toBe('denied');
    expect(error.message).toBe('Denied');

    const unauth = new SpaceDenied({ message: 'Unauthorized', status: 401 });
    expect(unauth.status).toBe(401);
  });

  it('preserves SpaceWriteError subclass chain under ArtifactAccessError', () => {
    const exists = new SpaceWriteError({ reason: 'exists', filePath: 'notes/a.md' });
    expect(exists).toBeInstanceOf(Error);
    expect(exists).toBeInstanceOf(ArtifactAccessError);
    expect(exists).toBeInstanceOf(SpaceWriteError);
    expect(exists._tag).toBe('SpaceWriteError');
    expect(exists.name).toBe('SpaceWriteError');
    expect(exists.reason).toBe('exists');
    expect(exists.filePath).toBe('notes/a.md');
    expect(exists.status).toBe(409);
    expect(exists.message).toBe('A file with this name already exists.');

    const ro = new SpaceWriteError({ reason: 'read-only' });
    expect(ro).toBeInstanceOf(ArtifactAccessError);
    expect(ro._tag).toBe('SpaceWriteError');
    expect(ro.status).toBe(403);
    expect(ro.message).toBe('This space is read-only.');
  });
});
