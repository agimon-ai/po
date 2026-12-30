import { expect, it } from 'vitest';

import { createStoryReviewRubric } from '../../src/services/storyReviewRubric';

it('keeps identical providers until the last owner releases', () => {
  const catalog = createStoryReviewRubric();
  const provider = { id: 'p', version: '1', mode: 'extend' as const, priority: 1, rules: [] };
  const first = catalog.register(provider);
  const second = catalog.register({ ...provider });
  first.dispose();
  first.dispose();
  const replace = () => catalog.register({ ...provider, version: '2' });
  expect(replace).toThrow();
  second.dispose();
  expect(replace).not.toThrow();
});
