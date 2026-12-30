import { describe, expect, it } from 'vitest';

import { StoryAttemptFallbackError } from '../../src/dataTypes/storyReviewErrors';

describe('po-review story review error identity', () => {
  it('StoryAttemptFallbackError carries tag, name, message, and Error prototype', () => {
    const error = new StoryAttemptFallbackError({ message: 'provider-failed' });
    expect(error).toBeInstanceOf(Error);
    expect(error).toBeInstanceOf(StoryAttemptFallbackError);
    expect(error._tag).toBe('StoryAttemptFallbackError');
    expect(error.name).toBe('StoryAttemptFallbackError');
    expect(error.message).toBe('provider-failed');
  });
});
