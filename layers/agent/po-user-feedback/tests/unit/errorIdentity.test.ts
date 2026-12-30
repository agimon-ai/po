import { describe, expect, it } from 'vitest';

import { FeedbackInputError } from '../../src/dataTypes/feedbackErrors';

describe('po-user-feedback error identity', () => {
  it('FeedbackInputError carries tag, name, message, and Error prototype', () => {
    const error = new FeedbackInputError({ message: 'Invalid input.' });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(FeedbackInputError);
    expect(error._tag).toBe('FeedbackInputError');
    expect(error.name).toBe('FeedbackInputError');
    expect(error.message).toBe('Invalid input.');
  });
});
