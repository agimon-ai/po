import type { ToolMessageRenderProps } from '@agimon-ai/po-core/web';

/** The tool accepts at most five references, so a longer list is not this tool's. */
const MAX_INPUT_IMAGES = 5;
const SHA256_HEX = /^[0-9a-f]{64}$/;
export function imagegenToolView({ args, result }: Pick<ToolMessageRenderProps, 'args' | 'result'>) {
  const prompt = typeof args.prompt === 'string' ? args.prompt : '';
  const editing =
    (Array.isArray(args.referenced_image_paths) && args.referenced_image_paths.length > 0) ||
    typeof args.num_last_images_to_include === 'number';
  // Only inline PNG results from this tool, never a URL supplied in details.
  const image = result?.content.find(
    (block): block is { type: 'image'; data: string; mimeType: 'image/png' } =>
      block !== null &&
      typeof block === 'object' &&
      'type' in block &&
      block.type === 'image' &&
      'mimeType' in block &&
      block.mimeType === 'image/png' &&
      'data' in block &&
      typeof block.data === 'string',
  );
  const src = image ? `data:image/png;base64,${image.data}` : undefined;
  const details = result?.details;
  const inlineOnly =
    details !== null &&
    typeof details === 'object' &&
    'saveWarning' in details &&
    typeof details.saveWarning === 'string';
  const inputImages =
    details !== null && typeof details === 'object' && 'inputImages' in details && Array.isArray(details.inputImages)
      ? details.inputImages
          .filter(
            (entry): entry is { path: string; sha256: string } =>
              entry !== null &&
              typeof entry === 'object' &&
              typeof entry.path === 'string' &&
              typeof entry.sha256 === 'string' &&
              SHA256_HEX.test(entry.sha256),
          )
          .slice(0, MAX_INPUT_IMAGES)
          .map(({ path, sha256 }) => ({ path, sha256 }))
      : [];
  const rawAuthFailure =
    details !== null && typeof details === 'object' && 'authFailure' in details ? details.authFailure : undefined;
  const authFailure =
    rawAuthFailure !== null &&
    typeof rawAuthFailure === 'object' &&
    !Array.isArray(rawAuthFailure) &&
    'kind' in rawAuthFailure &&
    (rawAuthFailure.kind === 'sign_in_required' ||
      rawAuthFailure.kind === 'missing_scope' ||
      rawAuthFailure.kind === 'capability_unavailable') &&
    'providerId' in rawAuthFailure &&
    rawAuthFailure.providerId === 'openai-codex'
      ? {
          kind: rawAuthFailure.kind as 'sign_in_required' | 'missing_scope' | 'capability_unavailable',
          providerId: 'openai-codex' as const,
        }
      : undefined;
  return { prompt, editing, src, inlineOnly, inputImages, authFailure };
}
