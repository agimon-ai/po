// @scaffold-generated
import { describe, expect, it } from 'vitest';

import { createSecretRedactionStream, redactSecrets } from '../../../src/services/secretRedaction';

const SECRET = 'canary "pass"/word';

function streamAll(chunks: readonly string[], secrets: readonly string[]): string {
  const stream = createSecretRedactionStream(secrets);
  return chunks.map((chunk) => stream.write(chunk)).join('') + stream.flush();
}

describe('redactSecrets', () => {
  it('redacts raw, JSON-escaped and URL-encoded forms in nested values and keys', () => {
    // Arrange
    const value = {
      text: `raw ${SECRET}`,
      json: JSON.stringify({ password: SECRET }),
      url: `https://example.test/?p=${encodeURIComponent(SECRET)}`,
      list: [SECRET, 1, null, true],
      [SECRET]: 'key',
    };

    // Act
    const redacted = redactSecrets(value, [SECRET]);

    // Assert
    expect(JSON.stringify(redacted)).not.toContain('canary');
    expect(redacted.text).toBe('raw [redacted]');
    expect(redacted.list).toEqual(['[redacted]', 1, null, true]);
    expect(redacted).toHaveProperty('[redacted]', 'key');
  });

  it('merges overlapping secrets into one redaction without leaving fragments', () => {
    // Arrange
    const secrets = ['abcdef', 'defghi'];

    // Act
    const redacted = redactSecrets('x abcdefghi y', secrets);

    // Assert
    expect(redacted).toBe('x [redacted] y');
  });

  it('returns values unchanged when no secret is non-empty', () => {
    // Arrange
    const value = { text: 'plain', count: 3 };

    // Act
    const redacted = redactSecrets(value, ['']);

    // Assert
    expect(redacted).toEqual(value);
  });
});

describe('createSecretRedactionStream', () => {
  it.each([
    ['one chunk', ['before s3cret-value after']],
    ['a secret split across chunks', ['before s3cr', 'et-va', 'lue after']],
    ['one character per chunk', 'before s3cret-value after'.split('')],
  ])('never emits a fragment for %s', (_case, chunks) => {
    // Arrange
    const secrets = ['s3cret-value'];

    // Act
    const output = streamAll(chunks, secrets);

    // Assert
    expect(output).toBe('before [redacted] after');
  });

  it('holds back a completed match that may still extend through an overlapping secret', () => {
    // Arrange
    const stream = createSecretRedactionStream(['abcdef', 'defghi']);

    // Act
    const first = stream.write('x abcdef');
    const rest = stream.write('ghi y') + stream.flush();

    // Assert
    expect(first).toBe('x ');
    expect(first + rest).toBe('x [redacted] y');
  });

  it('emits text immediately when there is nothing to redact and flushes an unmatched prefix', () => {
    // Arrange
    const plain = createSecretRedactionStream([]);
    const prefixed = createSecretRedactionStream(['secret']);

    // Act
    const immediate = plain.write('hello');
    const held = prefixed.write('a sec');
    const flushed = prefixed.flush();

    // Assert
    expect(immediate).toBe('hello');
    expect(held).toBe('');
    expect(flushed).toBe('a sec');
  });
});
