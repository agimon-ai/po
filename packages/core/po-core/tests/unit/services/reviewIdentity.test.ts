import { describe, expect, it } from 'vitest';

import {
  computeReviewContentHash as content,
  computeReviewDigest as digest,
  hashReviewTarget,
  buildReviewBinding,
  validateReviewBinding,
} from '../../../src/services/reviewIdentity';

describe('review identity', () => {
  it('binds exact Unicode, optional fields and ordered decoded image bytes', () => {
    const text = '雪 🌍 ';
    const image = { data: 'AP8=', mimeType: 'image/png' };
    const other = { ...image, data: 'APE=' };
    const golden = content({ text, images: [image] });
    expect(golden).toBe('3b4339420ee2612ff3c2ef1523f353780aa271433eb35d04261094364b5a7f64');
    expect(content({ text, images: [{ ...image, data: 'AP8' }] })).toBe(golden);
    for (const change of [
      { text: text.trim() },
      { inserted: '' },
      { structure: '' },
      { images: [other] },
      { images: [{ ...image, mimeType: 'image/jpeg' }] },
    ])
      expect(content({ text, images: [image], ...change })).not.toBe(golden);
    expect(content({ text, images: [image, other] })).not.toBe(content({ text, images: [other, image] }));
  });
  it('sorts nested keys, ignoring telemetry and callbacks only', () => {
    const golden = digest({ facts: { b: 2, a: 1 } });
    expect(golden).toBe('727fddac4c81608c45a79969d0f036f391deb0b98f85b36494af813d4341e3b6');
    expect(
      digest({ facts: { a: 1, b: 2 }, traceId: 'id', correlationId: 'id', attempts: [], onProgress: () => 0 }),
    ).toBe(golden);
  });
  it('distinguishes types, boundaries and effective settings', () => {
    const values = [undefined, null, '', new Uint8Array(), false, 0, ['a', 'bc'], ['ab', 'c']];
    expect(new Set(values.map((value) => digest({ value }))).size).toBe(values.length);
    for (const key of ['contentHash', 'policyRevision', 'promptRevision', 'evidenceDigest', 'model', 'tools', 'rules'])
      expect(digest({ [key]: 'a' })).not.toBe(digest({ [key]: 'b' }));
  });
  it('requires complete versioned bindings with strict hashes', () => {
    const input = {
      owner: 'review',
      purpose: 'post',
      targetHash: hashReviewTarget('draft'),
      contentHash: content({ text: 'hello' }),
      reviewDigest: digest({}),
      policyRevision: 'v1',
    };
    const binding = buildReviewBinding(input);
    expect(validateReviewBinding(binding)).toBe(true);
    expect(input.targetHash).not.toBe(hashReviewTarget('draft '));
    for (const bad of [
      null,
      input,
      { ...binding, version: 2 },
      { ...binding, owner: ' ' },
      { ...binding, extra: true },
      { ...binding, contentHash: 'z'.repeat(64) },
    ])
      expect(validateReviewBinding(bad)).toBe(false);
    expect(() => buildReviewBinding({ ...input, targetHash: 'bad' })).toThrow(TypeError);
  });
});
