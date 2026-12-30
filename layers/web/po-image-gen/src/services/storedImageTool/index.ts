import { isPoFeatureAuthError, isPoImageGenerationError, type PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { Check } from 'typebox/value';

import { IMAGEGEN_NAME } from '../../constants/imagegen';
import type { SessionImageArtifacts } from '../../schemas/contracts';
import { ImagegenParamsSchema } from '../../schemas/imagegen';
import { decodeImagePng } from '../imagePng';

// Keep references bounded even when all five are supplied in a single conversation.
function recentPngs(messages: readonly Record<string, unknown>[], count: number) {
  const images: { data: string; mimeType: string }[] = [];
  let remaining = 4 * 1024 * 1024;
  for (let i = messages.length - 1; i >= 0; i--) {
    const { role, content } = messages[i]!;
    if ((role !== 'user' && role !== 'toolResult') || !Array.isArray(content)) continue;
    for (let j = content.length - 1; j >= 0; j--) {
      const item: unknown = content[j];
      if (!item || typeof item !== 'object' || !('type' in item) || item.type !== 'image') continue;
      if (!('data' in item) || typeof item.data !== 'string' || !('mimeType' in item) || item.mimeType !== 'image/png')
        throw new Error('Attach PNG images to edit.');
      remaining -= decodeImagePng(item.data, remaining).length;
      images.push({ data: item.data, mimeType: item.mimeType });
      if (images.length === count) return images.reverse();
    }
  }
  throw new Error('Not enough conversation images to edit.');
}

export function createStoredImageTool(
  sessionId: string,
  lifetime: AbortSignal,
  storage: () => SessionImageArtifacts | undefined,
): PoHeadlessTool<typeof ImagegenParamsSchema> {
  return {
    name: IMAGEGEN_NAME,
    label: IMAGEGEN_NAME,
    parameters: ImagegenParamsSchema,
    executionMode: 'parallel',
    description:
      'Generate a PNG in session artifacts or edit recent attached PNGs (4 MiB total) using num_last_images_to_include. Local paths are not available.',
    async execute(toolCallId, params, cancellation, _update, context) {
      const signal = cancellation ? AbortSignal.any([lifetime, cancellation]) : lifetime;
      signal.throwIfAborted();
      if (!sessionId || context.sessionId !== sessionId)
        throw new Error('Image generation requires the owning session.');
      if (!Check(ImagegenParamsSchema, params) || !params.prompt.trim() || params.referenced_image_paths?.length)
        throw new Error('Provide a prompt and optional attached PNGs, not local paths.');
      const store = storage();
      if (!store)
        return {
          isError: true,
          content: [{ type: 'text', text: 'Image generation is unavailable.' }],
          details: { authFailure: { kind: 'capability_unavailable', providerId: 'openai-codex' } },
        };
      const count = params.num_last_images_to_include;
      const images = count ? recentPngs((await context.session.contextMessages?.()) ?? [], count) : [];
      signal.throwIfAborted();
      let saved;
      try {
        saved = await store.generate(
          {
            prompt: params.prompt,
            transparentBackground: params.transparent_background,
            images,
            correlationId: toolCallId,
          },
          signal,
        );
      } catch (error) {
        signal.throwIfAborted();
        if (isPoFeatureAuthError(error))
          return {
            isError: true,
            content: [{ type: 'text', text: error.message }],
            details: { authFailure: error.authFailure },
          };
        if (isPoImageGenerationError(error))
          return {
            isError: true,
            content: [{ type: 'text', text: error.message }],
            details: { failure: error.failure, requestId: error.requestId },
          };
        throw new Error('Image generation or session storage failed.');
      }
      context.client?.setStatus('image-gen.images', crypto.randomUUID());
      return {
        content: [{ type: 'text', text: 'Generated image saved in session artifacts: ' + saved.name }],
        details: { savedPath: saved.name },
      };
    },
  };
}
