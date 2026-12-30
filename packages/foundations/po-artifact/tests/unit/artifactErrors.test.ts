import { describe, expect, it } from 'vitest';

import { ArtifactReadError } from '../../src/dataTypes/artifactPreviewErrors';
import { ArtifactAccessError } from '../../src/exports/artifactFiles';

describe('po-artifact errors', () => {
  it('preserves ArtifactAccessError identity, fields, instanceof, and subclass chain', () => {
    const err = new ArtifactAccessError({ message: 'Forbidden', status: 403, code: 'folder' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ArtifactAccessError);
    expect(err._tag).toBe('ArtifactAccessError');
    expect(err.name).toBe('ArtifactAccessError');
    expect(err.status).toBe(403);
    expect(err.code).toBe('folder');
    expect(err.message).toBe('Forbidden');

    class ChildAccessError extends ArtifactAccessError {
      override readonly _tag = 'SpaceWriteError' as const;
      constructor() {
        super({ message: 'Read-only', status: 403 });
      }
    }
    const child = new ChildAccessError();
    expect(child).toBeInstanceOf(Error);
    expect(child).toBeInstanceOf(ArtifactAccessError);
    expect(child).toBeInstanceOf(ChildAccessError);
    expect(child._tag).toBe('SpaceWriteError');
    expect(child.name).toBe('SpaceWriteError');
  });

  it('preserves ArtifactReadError identity, fields, and instanceof', () => {
    const err = new ArtifactReadError({ message: 'Not found', status: 404, code: 'missing' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ArtifactReadError);
    expect(err._tag).toBe('ArtifactReadError');
    expect(err.name).toBe('ArtifactReadError');
    expect(err.status).toBe(404);
    expect(err.code).toBe('missing');
    expect(err.message).toBe('Not found');
  });
});
