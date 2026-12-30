import { describe, expect, it } from 'vitest';

import { TaskError } from '../../src/dataTypes/taskErrors';
import { CorruptStoreError } from '../../src/dataTypes/taskStoreErrors';

describe('po-task tagged errors', () => {
  it('preserves TaskError identity and fields', () => {
    const error = new TaskError({ code: 'invalid_input', message: 'Bad task input' });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(TaskError);
    expect(error._tag).toBe('TaskError');
    expect(error.name).toBe('TaskError');
    expect(error.code).toBe('invalid_input');
    expect(error.message).toBe('Bad task input');
  });

  it('preserves CorruptStoreError identity and fields', () => {
    const error = new CorruptStoreError({ message: 'Task store is not a task document' });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(CorruptStoreError);
    expect(error._tag).toBe('CorruptStoreError');
    expect(error.name).toBe('CorruptStoreError');
    expect(error.message).toBe('Task store is not a task document');
  });
});
