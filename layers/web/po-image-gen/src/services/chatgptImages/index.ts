import { PoImageGenerationError, type PoImageGenerationFailure } from '@agimon-ai/po-core/headless';
import {
  CHATGPT_SIGN_IN_HINT,
  CodexBackendNetworkError,
  CodexBackendNotReadyError,
  type CodexBackendService,
} from '@agimon-ai/po-core/sharedModels';
import { Effect, Result } from 'effect';
import { Base64 } from 'effect/encoding';

import { MAX_REFERENCE_BYTES, MAX_TOTAL_REFERENCE_BYTES } from '../../constants/imagegen';
import { ChatgptImageError } from '../../dataTypes/chatgptImageErrors';
import { decodeImagePng, imageByteLimit, MAX_IMAGE_BYTES } from '../imagePng';
import type { ChatgptImageClient, ChatgptImageRequest } from './type';

const LOGIN_MESSAGE = `Image generation needs a ChatGPT sign-in. ${CHATGPT_SIGN_IN_HINT}`;
const INVALID_RESPONSE = 'Image generation returned an invalid image.';
const PNG_SIGNATURE = new Uint8Array([137, 80, 78, 71, 13, 10, 26, 10]);

function record(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function decodeImage(data: string, limit: number): Uint8Array {
  if (!data || data.length > Math.ceil((limit * 4) / 3) + 4 || !/^[A-Za-z0-9+/]*={0,2}$/.test(data))
    throw new Error(INVALID_RESPONSE);
  const decoded = Base64.decode(data);
  if (Result.isFailure(decoded)) throw new Error(INVALID_RESPONSE);
  const bytes = decoded.success;
  if (bytes.length > limit || Base64.encode(bytes) !== data) throw new Error(INVALID_RESPONSE);
  return bytes;
}

function matchesMime(bytes: Uint8Array, mimeType: string): boolean {
  if (mimeType === 'image/png') return PNG_SIGNATURE.every((byte, index) => bytes[index] === byte);
  if (mimeType === 'image/jpeg') return bytes[0] === 255 && bytes[1] === 216 && bytes[2] === 255;
  return (
    mimeType === 'image/webp' &&
    String.fromCharCode(...bytes.subarray(0, 4)) === 'RIFF' &&
    String.fromCharCode(...bytes.subarray(8, 12)) === 'WEBP'
  );
}

function safeIdentifier(value: string | undefined): string | undefined {
  return value && /^[A-Za-z0-9_-]{1,256}$/.test(value) ? value : undefined;
}

function resetTime(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0 ? value : undefined;
}

function quotaFailure(body: unknown, headers: Readonly<Record<string, string>>): PoImageGenerationFailure | undefined {
  const error = record(body) && record(body.error) ? body.error : undefined;
  const limitId = headers['x-codex-active-limit'];
  if (error?.type !== 'usage_limit_reached' || (limitId !== 'image_gen' && limitId !== 'imagegen_premium'))
    return undefined;
  let resetsAt = resetTime(error.resets_at);
  if (resetsAt === undefined) {
    for (const window of ['primary', 'secondary']) {
      const prefix = `x-${limitId.replaceAll('_', '-')}-${window}`;
      const used = headers[`${prefix}-used-percent`];
      const reset = headers[`${prefix}-reset-at`];
      const windowReset = reset && /^\d{1,16}$/.test(reset) ? resetTime(Number(reset)) : undefined;
      if (
        used &&
        /^\d+(?:\.\d+)?$/.test(used) &&
        Number.isFinite(Number(used)) &&
        Number(used) >= 100 &&
        windowReset !== undefined
      )
        resetsAt = Math.max(resetsAt ?? 0, windowReset);
    }
  }
  return { kind: 'usage_limit_exceeded', limitId, ...(resetsAt === undefined ? {} : { resetsAt }) };
}

function validateRequest(request: ChatgptImageRequest, pngOnly: boolean): void {
  if (typeof request.prompt !== 'string' || !request.prompt.trim()) throw new Error('An image prompt is required.');
  if (request.transparentBackground !== undefined && typeof request.transparentBackground !== 'boolean')
    throw new Error('Invalid transparency option.');
  if (typeof request.correlationId !== 'string' || !/^[\x21-\x7e]{1,1024}$/.test(request.correlationId))
    throw new Error('Invalid image operation identifier.');
  if (request.images !== undefined && (!Array.isArray(request.images) || request.images.length > 5))
    throw new Error('At most five reference images are supported.');
  let total = 0;
  for (const image of request.images ?? []) {
    if (!record(image) || typeof image.data !== 'string' || typeof image.mimeType !== 'string')
      throw new Error('Invalid reference image.');
    if (pngOnly && image.mimeType !== 'image/png') throw new Error('Expected a PNG reference image.');
    const limit = Math.min(MAX_REFERENCE_BYTES, MAX_TOTAL_REFERENCE_BYTES - total);
    const bytes = pngOnly ? decodeImagePng(image.data, limit) : decodeImage(image.data, limit);
    total += bytes.length;
    if (!matchesMime(bytes, image.mimeType)) throw new Error('Invalid or oversized reference image.');
  }
}

/** Effect-based ChatGPT image client over the host-guarded Codex backend transport. */
export function createChatgptImageClient(backend: CodexBackendService): ChatgptImageClient & {
  generatePng: (request: ChatgptImageRequest, maxBytes?: number) => Effect.Effect<Uint8Array, Error>;
} {
  const send = (request: ChatgptImageRequest, pngOnly: boolean, maxBytes: number) =>
    Effect.gen(function* () {
      const limit = yield* Effect.try({
        try: () => {
          const cap = imageByteLimit(maxBytes);
          validateRequest(request, pngOnly);
          return cap;
        },
        catch: (error) =>
          new ChatgptImageError({ message: error instanceof Error ? error.message : String(error), cause: error }),
      });

      const response = yield* backend
        .request({
          path: request.images?.length ? 'images/edits' : 'images/generations',
          method: 'POST',
          headers: {
            originator: 'po_image_gen',
            'User-Agent': '@agimon-ai/po-image-gen',
            'Content-Type': 'application/json',
            'x-codex-image-turn-id': request.correlationId,
          },
          body: JSON.stringify({
            prompt: request.prompt,
            background: request.transparentBackground ? 'transparent' : 'opaque',
            model: 'gpt-image-2.6-flare',
            quality: 'auto',
            size: 'auto',
            ...(request.images?.length
              ? {
                  images: request.images.map((image) => ({
                    image_url: `data:${image.mimeType};base64,${image.data}`,
                  })),
                }
              : {}),
          }),
          maxResponseBytes: Math.ceil(limit / 3) * 4 + 1024 * 1024,
          loginMessage: LOGIN_MESSAGE,
        })
        .pipe(
          Effect.mapError((error) => {
            if (error instanceof CodexBackendNetworkError) {
              return new ChatgptImageError({
                message: `Image generation request failed${error.code ? ` (${error.code})` : ''}.`,
                cause: error,
              });
            }
            if (error instanceof CodexBackendNotReadyError) {
              return new ChatgptImageError({ message: error.message, cause: error });
            }
            return error instanceof Error ? error : new ChatgptImageError({ message: String(error), cause: error });
          }),
        );

      const requestId = safeIdentifier(response.headers['x-codex-imagegen-request-id']);
      if (!response.ok) {
        if (response.status === 429) {
          return yield* Effect.fail(
            new PoImageGenerationError({ requestId, failure: quotaFailure(response.json, response.headers) }),
          );
        }
        if (response.status === 403) {
          return yield* Effect.fail(
            new ChatgptImageError({ message: 'Image generation was denied for this account.' }),
          );
        }
        const reason = response.errorReason;
        return yield* Effect.fail(
          new ChatgptImageError({
            message: `Image generation request failed (HTTP ${String(response.status)}${reason ? `: ${reason}` : ''}${requestId ? `, request ${requestId}` : ''}).`,
          }),
        );
      }

      const body = response.json;
      const first =
        record(body) && Array.isArray(body.data) && (!pngOnly || body.data.length === 1)
          ? (body.data[0] as unknown)
          : undefined;
      if (!record(first) || typeof first.b64_json !== 'string')
        return yield* Effect.fail(new ChatgptImageError({ message: INVALID_RESPONSE }));
      if (pngOnly && first.mime_type !== undefined && first.mime_type !== 'image/png')
        return yield* Effect.fail(new ChatgptImageError({ message: INVALID_RESPONSE }));
      return { data: first.b64_json, requestId, generationId: first.generation_id, limit };
    });
  // Workers share one client per session to reject overlapping requests.
  let generating = false;
  return {
    available: backend.available,
    generatePng: (request, maxBytes = MAX_IMAGE_BYTES) =>
      Effect.suspend(() => {
        if (generating)
          return Effect.fail(new ChatgptImageError({ message: 'Image generation is already in progress.' }));
        generating = true;
        return send(request, true, maxBytes).pipe(
          Effect.flatMap(({ data, limit }) =>
            Effect.try({
              try: () => decodeImagePng(data, limit),
              catch: (cause) => new ChatgptImageError({ message: INVALID_RESPONSE, cause }),
            }),
          ),
          Effect.ensuring(
            Effect.sync(() => {
              generating = false;
            }),
          ),
        );
      }),
    generate: (request) =>
      Effect.gen(function* () {
        const { data, requestId, generationId } = yield* send(request, false, MAX_IMAGE_BYTES);
        const bytes = yield* Effect.try({
          try: () => decodeImage(data, MAX_IMAGE_BYTES),
          catch: (cause) => new ChatgptImageError({ message: INVALID_RESPONSE, cause }),
        });
        if (!matchesMime(bytes, 'image/png'))
          return yield* Effect.fail(new ChatgptImageError({ message: INVALID_RESPONSE }));
        return {
          data,
          mimeType: 'image/png' as const,
          ...(requestId ? { requestId } : {}),
          ...(typeof generationId === 'string' && /^[A-Za-z0-9_-]{1,256}$/.test(generationId) ? { generationId } : {}),
        };
      }),
  };
}

export type { ChatgptImageClient, ChatgptImageRequest, ChatgptImageResult } from './type';
