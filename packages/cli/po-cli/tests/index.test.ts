import { describe, expect, it } from 'vitest';

import * as publicApi from '../src/exports';

describe('Po public API', () => {
  it('publishes reusable APIs without a default entry', () => {
    expect(publicApi).not.toHaveProperty('default');
  });
});
