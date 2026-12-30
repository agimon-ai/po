import { isPoProtocolError, PoProtocolError, RootBoundReplaceError } from '../src/exports';
import { PathError, UnsafePathError } from '../src/exports/delta';
import { ExecutionError, FileError } from '../src/exports/env';

describe('@agimon-ai/po-contract error identity', () => {
  it('preserves PoProtocolError brand instanceof across copies, fields, and JSON serialization', () => {
    const err = new PoProtocolError({ code: 'forbidden', message: 'Access denied', reason: 'policy' });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(PoProtocolError);
    expect(isPoProtocolError(err, 'forbidden')).toBe(true);
    expect(err._tag).toBe('PoProtocolError');
    expect(err.name).toBe('PoProtocolError');
    expect(err.code).toBe('forbidden');
    expect(err.message).toBe('Access denied');
    expect(err.reason).toBe('policy');

    // Cross-copy brand check: a plain object carrying Symbol.for('po/protocol-error') is instanceof PoProtocolError.
    const foreignCopy = {
      [Symbol.for('po/protocol-error')]: true,
      code: 'reloading',
      message: 'Reloading',
    };
    expect(foreignCopy instanceof PoProtocolError).toBe(true);
    expect(isPoProtocolError(foreignCopy, 'reloading')).toBe(true);
    expect({ code: 'reloading', message: 'Reloading' } instanceof PoProtocolError).toBe(false);

    const parsed = JSON.parse(JSON.stringify(err)) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      _tag: 'PoProtocolError',
      code: 'forbidden',
      message: 'Access denied',
      reason: 'policy',
    });
  });

  it('preserves FileError identity, errno fields, and JSON serialization', () => {
    const cause = new Error('ENOENT');
    const err = new FileError({
      code: 'not_found',
      message: 'Missing file',
      path: '/tmp/a',
      cause,
      nativeCode: 'ENOENT',
      syscall: 'open',
      dest: '/tmp/b',
    });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(FileError);
    expect(err._tag).toBe('FileError');
    expect(err.name).toBe('FileError');
    expect(err.code).toBe('not_found');
    expect(err.message).toBe('Missing file');
    expect(err.path).toBe('/tmp/a');
    expect(err.cause).toBe(cause);
    expect(err.nativeCode).toBe('ENOENT');
    expect(err.syscall).toBe('open');
    expect(err.dest).toBe('/tmp/b');

    const parsed = JSON.parse(JSON.stringify(err)) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      _tag: 'FileError',
      code: 'not_found',
      message: 'Missing file',
      path: '/tmp/a',
      nativeCode: 'ENOENT',
      syscall: 'open',
      dest: '/tmp/b',
    });
  });

  it('preserves ExecutionError identity, spillPath, and JSON serialization', () => {
    const cause = new Error('SIGKILL');
    const err = new ExecutionError({
      code: 'timeout',
      message: 'timeout:30',
      cause,
      spillPath: '/tmp/spill.log',
    });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(ExecutionError);
    expect(err._tag).toBe('ExecutionError');
    expect(err.name).toBe('ExecutionError');
    expect(err.code).toBe('timeout');
    expect(err.message).toBe('timeout:30');
    expect(err.cause).toBe(cause);
    expect(err.spillPath).toBe('/tmp/spill.log');

    const parsed = JSON.parse(JSON.stringify(err)) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      _tag: 'ExecutionError',
      code: 'timeout',
      message: 'timeout:30',
      spillPath: '/tmp/spill.log',
    });
  });

  it('preserves RootBoundReplaceError identity and status', () => {
    const err = new RootBoundReplaceError({ message: 'File changed.', status: 409 });
    expect(err).toBeInstanceOf(Error);
    expect(err).toBeInstanceOf(RootBoundReplaceError);
    expect(err._tag).toBe('RootBoundReplaceError');
    expect(err.name).toBe('RootBoundReplaceError');
    expect(err.message).toBe('File changed.');
    expect(err.status).toBe(409);

    const parsed = JSON.parse(JSON.stringify(err)) as Record<string, unknown>;
    expect(parsed).toMatchObject({
      _tag: 'RootBoundReplaceError',
      message: 'File changed.',
      status: 409,
    });
  });

  it('preserves UnsafePathError and PathError identity and getter messages', () => {
    const unsafe = new UnsafePathError({ segment: '__proto__' });
    expect(unsafe).toBeInstanceOf(Error);
    expect(unsafe).toBeInstanceOf(UnsafePathError);
    expect(unsafe._tag).toBe('UnsafePathError');
    expect(unsafe.name).toBe('UnsafePathError');
    expect(unsafe.segment).toBe('__proto__');
    expect(unsafe.message).toBe('unsafe path segment: __proto__');

    const pathErr = new PathError({ path: ['a', 1] });
    expect(pathErr).toBeInstanceOf(Error);
    expect(pathErr).toBeInstanceOf(PathError);
    expect(pathErr._tag).toBe('PathError');
    expect(pathErr.name).toBe('PathError');
    expect(pathErr.path).toEqual(['a', 1]);
    expect(pathErr.message).toBe('unresolvable path: ["a",1]');
  });
});
