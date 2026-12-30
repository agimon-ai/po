import { describe, expect, it } from 'vitest';

import { redactGoalEvidence } from '../../src/exports/review';

describe('goal review redaction', () => {
  it.each([
    'Authorization: Bearer privateValue',
    'Basic privateValue',
    '{"api_key":"privateValue"}',
    'https://user:privateValue@example.com?token=privateValue',
    'run --password "a privateValue"',
    'github_pat_privateValue',
    '-----BEGIN OPENSSH PRIVATE KEY-----\nprivateValue\n-----END OPENSSH PRIVATE KEY-----',
  ])('removes secrets from %s', (input) => {
    expect(redactGoalEvidence(input)).not.toContain('privateValue');
  });

  it('preserves useful output', () => {
    const output = 'pnpm test: 42 passed. Exit: 0';
    expect(redactGoalEvidence(output)).toBe(output);
  });
});
