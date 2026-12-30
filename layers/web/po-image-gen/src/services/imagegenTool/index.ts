import { isPoFeatureAuthError, isPoImageGenerationError, type PoHeadlessTool } from '@agimon-ai/po-core/headless';
import { Effect, Path, Result } from 'effect';

import { IMAGEGEN_DESCRIPTION, IMAGEGEN_NAME } from '../../constants/imagegen';
import { ImageIoError } from '../../dataTypes/imageIoErrors';
import { ImagegenParamsSchema } from '../../schemas/imagegen';
import type { ChatgptImageClient } from '../chatgptImages/type';
import { saveImageArtifact } from '../imageArtifacts';
import { imageIo } from '../imageIo';
import { readImageReferences, recentConversationImages } from '../imageReferences';
import type { ImagegenDetails } from './type';

/** Copies a saved image into the session's artifacts; the same copy a click on the image makes. */
export type ImageArtifactPromoter = (id: string, signal: AbortSignal) => Promise<unknown>;

export type ImageEffectRunner = <A, E>(effect: Effect.Effect<A, E, Path.Path>, signal?: AbortSignal) => Promise<A>;

export function createImagegenTool(
  home: string,
  temporaryDirectory?: string,
  promote?: ImageArtifactPromoter,
  imageClient?: () => ChatgptImageClient | undefined,
  runEffect?: ImageEffectRunner,
): PoHeadlessTool<typeof ImagegenParamsSchema> {
  return createSessionImageTool(
    home,
    temporaryDirectory,
    promote ? (id, signal) => imageIo(() => promote(id, signal)) : undefined,
    imageClient,
    runEffect,
  );
}
export function createSessionImageTool(
  home: string,
  temporaryDirectory?: string,
  promote?: (id: string, signal: AbortSignal) => Effect.Effect<unknown, Error, Path.Path>,
  imageClient?: () => ChatgptImageClient | undefined,
  runEffect?: ImageEffectRunner,
): PoHeadlessTool<typeof ImagegenParamsSchema> {
  return {
    name: IMAGEGEN_NAME,
    label: IMAGEGEN_NAME,
    description: IMAGEGEN_DESCRIPTION,
    parameters: ImagegenParamsSchema,
    executionMode: 'parallel',
    async execute(toolCallId, params, signal, _onUpdate, context) {
      signal?.throwIfAborted();
      if (!params.prompt.trim()) throw new Error('Image prompts must not be blank.');
      const client = imageClient?.();
      const unavailable = (message: string) => {
        return {
          content: [{ type: 'text' as const, text: message }],
          details: {
            authFailure: {
              kind: client && runEffect ? 'sign_in_required' : 'capability_unavailable',
              providerId: 'openai-codex',
            },
          } satisfies ImagegenDetails,
          isError: true,
        };
      };
      if (!client || !runEffect) return unavailable('Image generation is not available on this host.');
      const program = Effect.gen(function* () {
        const providerSpan = Effect.withSpan('po_image_gen.provider', {}, { captureStackTrace: false });
        const available = yield* client.available.pipe(providerSpan);
        if (!available)
          return unavailable(
            'Image generation needs a ChatGPT sign-in. Sign in to OpenAI Codex under Settings > Providers.',
          );
        const paths = params.referenced_image_paths ?? [];
        const count = params.num_last_images_to_include;
        if (paths.length > 0 && count !== undefined)
          return yield* Effect.fail(
            new ImageIoError({ message: 'Provide only one of referenced_image_paths or num_last_images_to_include.' }),
          );
        let images: { data: string; mimeType: string }[];
        let inputImages: { path: string; sha256: string }[] = [];
        if (count === undefined) ({ images, inputImages } = yield* readImageReferences(paths, signal));
        else {
          if (!context.session.contextMessages)
            return yield* Effect.fail(
              new ImageIoError({ message: 'Conversation images are unavailable in this session.' }),
            );
          const messages = yield* imageIo(() => context.session.contextMessages!());
          images = yield* imageIo(() => recentConversationImages(messages, count));
        }
        const generated = yield* Effect.result(
          client
            .generate({
              prompt: params.prompt,
              transparentBackground: params.transparent_background,
              images,
              correlationId: toolCallId,
            })
            .pipe(providerSpan),
        );
        if (Result.isFailure(generated)) {
          const error = generated.failure;
          if (isPoFeatureAuthError(error)) {
            return {
              content: [{ type: 'text' as const, text: error.message }],
              details: { authFailure: error.authFailure } satisfies ImagegenDetails,
              isError: true,
            };
          }
          if (!isPoImageGenerationError(error)) return yield* Effect.fail(error);
          return {
            content: [{ type: 'text' as const, text: error.message }],
            details: { requestId: error.requestId, failure: error.failure } satisfies ImagegenDetails,
            isError: true,
          };
        }
        const result = generated.success;
        const details: ImagegenDetails = { requestId: result.requestId, generationId: result.generationId };
        if (inputImages.length > 0) details.inputImages = inputImages;
        const saved = yield* Effect.result(
          saveImageArtifact(
            home,
            context.sessionId,
            toolCallId,
            result.data,
            signal,
            temporaryDirectory,
            params.prompt,
          ),
        );
        if (Result.isSuccess(saved)) details.savedPath = saved.success;
        else {
          details.saveWarning = 'Image generated, but could not be saved. The inline image is still available.';
        }
        if (details.savedPath && promote) {
          const id = (yield* Path.Path).basename(details.savedPath, '.png');
          yield* promote(id, signal ?? (yield* Effect.abortSignal)).pipe(
            Effect.catch(() =>
              Effect.logWarning('Generated image artifact copy failed. Opening the image retries the copy.'),
            ),
          );
        }
        if (details.savedPath) context.client?.setStatus('image-gen.images', crypto.randomUUID());
        return {
          content: [
            { type: 'image' as const, data: result.data, mimeType: result.mimeType },
            {
              type: 'text' as const,
              text: details.savedPath
                ? `Generated image saved to ${details.savedPath}. Copy it when using another destination and preserve the original.`
                : details.saveWarning!,
            },
          ],
          details,
        };
      });
      return runEffect(Effect.scoped(program), signal);
    },
  };
}
