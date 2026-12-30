import { describe, expect, it } from 'vitest';

import { imageTitle } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/artifactFiles';

describe('imageTitle', () => {
  it('reads the label before the content hash in sentence case', () => {
    expect(imageTitle('a-red-fox-in-snow-ab12cd34ef56.png')).toBe('A red fox in snow');
    expect(imageTitle('a-red-fox-in-snow-9f8e7d6c5b4a.png')).toBe('A red fox in snow');
  });

  it('reads the fallback label and an unknown name', () => {
    expect(imageTitle('image-0a1b2c3d4e5f.png')).toBe('Image');
    expect(imageTitle('logo.png')).toBe('Logo');
  });
});
