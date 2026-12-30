import { Effect } from 'effect';

import { createCheckOperations, designRecord, designString } from './shared';
import type { DesignMetadataInput, DesignOperations, DesignOperationsOptions, DesignPreviewInput } from './type';
export { admitDesignPath, createDesignCheckFiles, designRecord, designString } from './shared';
export function createDesignOperations(options: DesignOperationsOptions): DesignOperations {
  const { run, io, resolve, write, check, verify } = createCheckOperations(options);
  const metadata = Effect.fn('styleSystem.metadata')(function* (input: DesignMetadataInput, signal: AbortSignal) {
    const record = designRecord(input, ['storyPath', 'appPath']);
    const storyPath = designString(record, 'storyPath')!;
    const appPath = designString(record, 'appPath', true);
    const request = {
      storyPath: yield* resolve(storyPath, 'storyPath', signal),
      ...(appPath === undefined ? {} : { appPath: yield* resolve(appPath, 'appPath', signal) }),
    };
    return yield* io(() => options.previews.metadata(request));
  });
  const preview = Effect.fn('styleSystem.preview')(function* (input: DesignPreviewInput, signal: AbortSignal) {
    const record = designRecord(input, ['appPath', 'storyPath', 'storyExport', 'theme', 'outputPath']);
    const appPath = designString(record, 'appPath')!;
    const storyPath = designString(record, 'storyPath')!;
    const storyExport = designString(record, 'storyExport')!;
    if (!/^[A-Za-z_$][A-Za-z0-9_$]*$/u.test(storyExport)) throw new Error('storyExport must be an exact named export.');
    const theme = designString(record, 'theme', true);
    const outputPath = designString(record, 'outputPath', true);
    const admittedOutput =
      outputPath === undefined ? undefined : yield* resolve(outputPath, 'outputPath', signal, true);
    const admittedApp = yield* resolve(appPath, 'appPath', signal);
    const admittedStory = yield* resolve(storyPath, 'storyPath', signal);
    signal.throwIfAborted();
    const defaultColorScheme = theme === undefined ? options.colorScheme?.() : undefined;
    const result = yield* Effect.acquireRelease(
      io(() =>
        options.previews.build(
          {
            appPath: admittedApp,
            storyPath: admittedStory,
            storyExport,
            ...(theme === undefined ? {} : { theme }),
            ...(defaultColorScheme === undefined ? {} : { defaultColorScheme }),
          },
          signal,
        ),
      ),
      (built) => Effect.promise(() => options.previews.dispose(built.handle)),
    );
    signal.throwIfAborted();
    if (admittedOutput !== undefined) yield* write(admittedOutput, result.html, signal);
    return {
      handle: result.handle,
      storyPath: result.storyPath,
      storyExport: result.storyExport,
      sourceSha256: result.sourceSha256,
      ...(admittedOutput === undefined
        ? { html: result.html }
        : { outputPath: options.path.relative(options.workspaceRoot, admittedOutput) }),
    };
  });
  return {
    metadata: (input, signal) => run(metadata(input, signal), signal),
    check,
    verify,
    preview: (input, signal) => run(Effect.scoped(preview(input, signal)), signal),
  };
}
