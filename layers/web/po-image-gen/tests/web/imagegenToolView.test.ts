import { toolMessagePropsFixture } from '@agimon-ai/po-web-dashboard/testing';
import { describe, expect, it } from 'vitest';

import { imagegenToolView } from '../../src/extensions/workspaces/sessions/(frontend)/tool/_lib/imagegenToolView';

const view = (overrides: Omit<Parameters<typeof toolMessagePropsFixture>[0], 'toolName'>) =>
  imagegenToolView(toolMessagePropsFixture({ toolName: 'imagegen', ...overrides }).props);

describe('imagegen renderer view', () => {
  it('targets Codex for openai-codex sign-in failures', () => {
    const authFailure = { kind: 'sign_in_required', providerId: 'openai-codex' };
    expect(view({ result: { content: [], details: { authFailure } } }).authFailure).toEqual({
      kind: 'sign_in_required',
      providerId: 'openai-codex',
    });
  });

  it('shows the prompt, local edit mode and inline PNG only', () => {
    expect(
      view({
        args: { prompt: 'Edit sky', referenced_image_paths: ['/tmp/sky.png'] },
        result: {
          content: [{ type: 'image', data: 'cG5n', mimeType: 'image/png' }],
          details: { savedPath: '/tmp/output.png' },
        },
      }),
    ).toEqual({
      prompt: 'Edit sky',
      editing: true,
      src: 'data:image/png;base64,cG5n',
      inlineOnly: false,
      inputImages: [],
    });
  });
  it('lists only well-formed input images, at most five', () => {
    const sha256 = 'a'.repeat(64);
    const inputImages = [
      { path: '/tmp/a.png', sha256, extra: 'dropped' },
      { path: '/tmp/bad.png', sha256: 'A'.repeat(64) },
      { path: 7, sha256 },
      null,
      ...Array.from({ length: 6 }, (_, index) => ({ path: `/tmp/${String(index)}.png`, sha256 })),
    ];
    const listed = view({ args: {}, result: { content: [], details: { inputImages } } }).inputImages;
    expect(listed).toHaveLength(5);
    expect(listed[0]).toEqual({ path: '/tmp/a.png', sha256 });
    expect(view({ args: {}, result: { content: [], details: { inputImages: 'x' } } }).inputImages).toEqual([]);
  });
  it('preserves explicit save failures as inline-only without accepting saved-path authority', () => {
    expect(
      view({ args: {}, result: { content: [], details: { saveWarning: 'Disk full', savedPath: '/old.png' } } })
        .inlineOnly,
    ).toBe(true);
  });
  it('does not load arbitrary result detail URLs or unsupported image MIME types', () => {
    expect(
      view({ args: {}, result: { content: [], details: { url: 'https://example.com/image.png' } } }).src,
    ).toBeUndefined();
    expect(
      view({
        args: {},
        result: { content: [{ type: 'image', data: 'svg', mimeType: 'image/svg+xml' }], details: null },
      }).src,
    ).toBeUndefined();
    expect(view({ args: {} })).toEqual({
      prompt: '',
      editing: false,
      src: undefined,
      inlineOnly: false,
      inputImages: [],
    });
  });
});
