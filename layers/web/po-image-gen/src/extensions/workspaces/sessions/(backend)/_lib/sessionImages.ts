import { poHomeDirectory } from '@agimon-ai/po-core/piSettings';
import { PO_FILE_ACCESS_CONTRACT } from '@agimon-ai/po-core/platform';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_GUARDED_FILES_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_CODEX_BACKEND_CONTRACT } from '@agimon-ai/po-core/sharedModels';
import { Cause, Effect, Exit, Result, Path } from 'effect';

import { IMAGE_ARTIFACTS_CONTRACT } from '../../../../../schemas/contracts';
import { createChatgptImageClient } from '../../../../../services/chatgptImages';
import { imageArtifactDirectory } from '../../../../../services/imageArtifacts';
import { createSessionImageTool } from '../../../../../services/imagegenTool';
import { createImagePromotion } from '../../../../../services/imagePromotion';
import type { ImagePromotionBinding } from '../../../../../services/imagePromotion/type';
import { createImageApi } from '../api/images/_lib/imageApi';

export const sessionImages = Effect.fnUntraced(function* (sessionId: string, signal: AbortSignal) {
  const path = yield* Path.Path;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const invocation = yield* PoInvocation;
  const runEffect = async <A, E>(effect: Effect.Effect<A, E, Path.Path>, runSignal?: AbortSignal): Promise<A> => {
    const combined = runSignal ? AbortSignal.any([signal, runSignal]) : signal;
    combined.throwIfAborted();
    const fs = scope.resolve(PO_FS_CONTRACT);
    const guardedFiles = scope.resolve(PO_GUARDED_FILES_CONTRACT);
    let provided = Effect.provideService(effect, Path.Path, path);
    if (fs !== undefined) provided = Effect.provideService(provided, PO_FS_CONTRACT, fs);
    if (guardedFiles !== undefined) provided = Effect.provideService(provided, PO_GUARDED_FILES_CONTRACT, guardedFiles);
    const exit = await invocation.runExit(provided, { signal: combined });
    if (Exit.isSuccess(exit)) return exit.value;
    if (Cause.hasInterruptsOnly(exit.cause) && combined.aborted) combined.throwIfAborted();
    if (!Cause.hasDies(exit.cause)) {
      const failure = Cause.findError(exit.cause);
      if (Result.isSuccess(failure)) {
        throw failure.success instanceof Error
          ? failure.success
          : new Error(String(failure.success), { cause: failure.success });
      }
    }
    throw new Error('Image generation failed.', { cause: exit.cause });
  };
  if (!host.context.homeDirectory) throw new Error('Image generation requires the configured server home.');
  const environment = host.context.environment ?? {};
  const home = poHomeDirectory(host.context.homeDirectory, environment, path);
  const temporaryDirectory = environment.PO_SESSION_TEMP_DIR;
  // Every generated image also lands in the session's artifacts, so it is listed with the files Po made.
  // Read at use time: the file system and artifact storage may bind or rebind while the session runs.
  let promotion: ImagePromotionBinding | undefined;
  const binding = (): ImagePromotionBinding | undefined => {
    const fs = scope.resolve(PO_FS_CONTRACT);
    const storage = scope.resolve(IMAGE_ARTIFACTS_CONTRACT);
    if (fs === undefined || storage === undefined) return undefined;
    if (promotion?.fs !== fs || promotion.storage !== storage) promotion = { fs, storage, signal };
    return promotion;
  };
  // A paired client opens the images this tool writes, wherever the host put them; closes with the session.
  const fileAccess = scope.resolve(PO_FILE_ACCESS_CONTRACT);
  if (fileAccess !== undefined) {
    const close = fileAccess.register(yield* imageArtifactDirectory(path, home, sessionId, temporaryDirectory));
    yield* Effect.addFinalizer(() => Effect.sync(close));
  }
  const imageClient = () => {
    const backend = scope.resolve(PO_CODEX_BACKEND_CONTRACT);
    return backend ? createChatgptImageClient(backend) : undefined;
  };
  const promote = createImagePromotion(home, sessionId, environment, binding, signal);
  const tool = createSessionImageTool(home, temporaryDirectory, promote, imageClient, runEffect);
  return { tool, api: createImageApi(home, runEffect, promote, signal, sessionId) };
});
