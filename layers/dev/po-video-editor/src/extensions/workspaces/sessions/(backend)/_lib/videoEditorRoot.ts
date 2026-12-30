import { ARTIFACTS_CONTRACT } from '@agimon-ai/po-artifact';
import { artifactRoot } from '@agimon-ai/po-artifact/artifactFiles';
import { PO_AUTHOR_CONTRACT } from '@agimon-ai/po-author';
import { PO_CODEMODE_CONTRACT } from '@agimon-ai/po-core/codemode';
import { PoHeadlessHost, type PoHeadlessResource } from '@agimon-ai/po-core/headless';
import { BACKGROUND_CONTEXT, getOrThrow } from '@agimon-ai/po-core/platform';
import { PoInvocation } from '@agimon-ai/po-core/pluginAbi';
import {
  PO_FS_CONTRACT,
  PO_GUARDED_FILES_CONTRACT,
  PO_HOST_NETWORK_CONTRACT,
  PO_HOST_PROCESS_CONTRACT,
  PO_HOST_RUNTIME_CONTRACT,
  PO_HOST_TERMINAL_CONTRACT,
  PO_MODULE_LOADER_CONTRACT,
  PO_PACKAGE_RESOURCE_CONTRACT,
  PO_SERVER_HOST_CONTRACT,
  PO_SERVER_SCOPE_CONTRACT,
} from '@agimon-ai/po-core/serverPlugin';
import { PO_WORKSPACE_REGISTRY_CONTRACT } from '@agimon-ai/po-core/workspaceRegistry';
import { createScaffoldTemplates, scaffoldLibraryFor } from '@agimon-ai/po-scaffold';
import { Effect, Path, Scope } from 'effect';

import { HYPERFRAMES_CANVAS_TYPE, VIDEO_EDITOR_PACKAGE } from '../../../../../constants/videoEditor';
import { createStudioManager } from '../../../../../services/hyperframesStudio';
import { createNodeFileGuard, createStudioProcessLauncher } from '../../../../../services/studioHost';
import { createVideoEditorNamespace } from '../../../../../services/videoEditorNamespace';
import { createVideoEditorService } from '../../../../../services/videoEditorService';
import { isHyperframesPath, type PoVideoEditorService } from '../../../../../services/videoEditorService/contract';

// po-codemode is optional: resolve its services through Effect DI tags and take only its types.

const AUTHOR_GUIDE_PATH = `src/prompts/codemode-how-to-author-${HYPERFRAMES_CANVAS_TYPE}/SKILL.md`;

/** Builds this session's video editor (published as `po/video-editor`) and wires codemode and Author. */
export const buildVideoEditor = Effect.gen(function* () {
  const invocation = yield* PoInvocation;
  const path = yield* Path.Path;
  const host = yield* PO_SERVER_HOST_CONTRACT;
  const hostProcess = yield* PO_HOST_PROCESS_CONTRACT;
  const hostNetwork = yield* PO_HOST_NETWORK_CONTRACT;
  const hostRuntime = yield* PO_HOST_RUNTIME_CONTRACT;
  const scope = yield* PO_SERVER_SCOPE_CONTRACT;
  const packageResource = yield* PO_PACKAGE_RESOURCE_CONTRACT;
  const agent = yield* PoHeadlessHost;
  const fs = yield* PO_FS_CONTRACT;
  const authorGuide: PoHeadlessResource = {
    name: `codemode-how-to-author-${HYPERFRAMES_CANVAS_TYPE}`,
    description:
      'Review an open HyperFrames composition: Studio selection, timed shots and time-coded stage annotations.',
    kind: 'skill',
    path: packageResource.path(import.meta.url, AUTHOR_GUIDE_PATH),
    read: () => packageResource.read(import.meta.url, AUTHOR_GUIDE_PATH),
  };
  const { sessionId, workspaceId, cwd, environment, homeDirectory } = host.context;
  if (host.scope !== 'session' || !sessionId)
    return yield* Effect.die(new Error('This plugin requires a session scope.'));
  // Abort host requests before awaiting the session's render fibers on unmount.
  const jobScope = yield* Scope.fork(yield* Effect.scope);
  const signal = yield* Effect.abortSignal;
  const assertAvailable = () => {
    signal.throwIfAborted();
    agent.assertActive(VIDEO_EDITOR_PACKAGE);
  };
  // Optional: without Artifacts the list simply is not open to refresh. Read per use; it may rebind.
  const artifacts = () => scope.resolve(ARTIFACTS_CONTRACT);
  const moduleLoader = scope.resolve(PO_MODULE_LOADER_CONTRACT);
  const hostTerminal = scope.resolve(PO_HOST_TERMINAL_CONTRACT);
  const guardedFiles = scope.resolve(PO_GUARDED_FILES_CONTRACT);
  const studios = createStudioManager(
    invocation,
    createStudioProcessLauncher({
      path,
      hostProcess,
      hostNetwork,
      hostRuntime,
      ...(moduleLoader ? { moduleLoader } : {}),
      environment,
      homeDirectory,
    }),
  );

  yield* Effect.addFinalizer(() =>
    Effect.promise(() => {
      studios.dispose();
      return studios.drain();
    }),
  );

  const service = createVideoEditorService({
    jobScope,
    invocation,
    sessionId,
    signal,
    assertAvailable,
    workspaceRoot: () => agent.context.cwd ?? cwd,
    // The host admits the folder; the browser never names a root.
    artifactRoot: () => (environment === undefined ? undefined : artifactRoot(path, sessionId, environment)),
    workflowVisible: () => artifacts()?.workflowVisible,
    async openVideoScaffold(resolved, callSignal) {
      try {
        const { library } = scaffoldLibraryFor(
          { path, host, scope },
          fs,
          resolved.workspaceRoot ? { workspaceRoot: resolved.workspaceRoot } : {},
        );
        const opened = await library.openTemplate(
          { set: 'video-editor', kind: 'boilerplate', name: 'video' },
          callSignal,
        );
        return createScaffoldTemplates({
          path,
          fs,
          readTemplate: opened.source.readTemplate,
          ...(resolved.workspaceRoot ? { workspaceRoot: resolved.workspaceRoot } : {}),
          artifactRoot: resolved.artifactRoot,
          workflowVisible: resolved.workflowVisible,
        });
      } catch (error) {
        callSignal.throwIfAborted();
        // Only missing or disabled sets map to the caller's scaffold_disabled response.
        if (error instanceof Error && /^scaffold_set_(unknown|off):/u.test(error.message)) return undefined;
        throw new Error('Failed to open the video scaffold.', { cause: error });
      }
    },
    files: {
      canonicalPath: async (filePath) => getOrThrow(await fs.canonicalPath(filePath, BACKGROUND_CONTEXT)),
      fileInfo: async (filePath) => {
        const info = getOrThrow(await fs.fileInfo(filePath, BACKGROUND_CONTEXT));
        return { isFile: info.kind === 'file', size: info.size };
      },
      readTextFile: async (filePath) => getOrThrow(await fs.readTextFile(filePath, BACKGROUND_CONTEXT)),
    },
    fileGuard: createNodeFileGuard({
      path,
      fs,
      platform: hostProcess.platform,
      ...(guardedFiles ? { guardedFiles } : {}),
      ...(hostTerminal ? { hostTerminal } : {}),
    }),
    path,
    studios,
    // The registry caches .po/workspaces.yaml; an edit applies after a workspace reload.
    async themeSetting() {
      const registry = scope.resolve(PO_WORKSPACE_REGISTRY_CONTRACT);
      if (registry === undefined || !workspaceId) return undefined;
      const resolution = await registry.resolve({ id: workspaceId });
      if (resolution.status !== 'found') return undefined;
      const settings = resolution.workspace.metadata.videoEditor;
      return typeof settings === 'object' && settings !== null ? (settings as { theme?: unknown }).theme : undefined;
    },
    onArtifactChanged: () => artifacts()?.notifyChanged(sessionId),
  });
  // Codemode and Author may bind after this package mounts; follow re-registers whenever either changes.
  const stopCodemode = scope.follow(PO_CODEMODE_CONTRACT, (codemode) => {
    const registration = new AbortController();
    const handle = codemode.register(
      VIDEO_EDITOR_PACKAGE,
      createVideoEditorNamespace({
        sessionId,
        signal: AbortSignal.any([signal, registration.signal]),
        service,
        assertAvailable,
      }),
    );
    return () => {
      registration.abort();
      handle.dispose();
    };
  });
  yield* Effect.addFinalizer(() => Effect.sync(stopCodemode));
  const stopAuthor = scope.follow(PO_AUTHOR_CONTRACT, (author) => {
    const registration = author.registerCanvasType({
      type: HYPERFRAMES_CANVAS_TYPE,
      match: isHyperframesPath,
      guide: authorGuide,
    });
    return () => registration.dispose();
  });
  yield* Effect.addFinalizer(() => Effect.sync(stopAuthor));
  const editor: PoVideoEditorService = service;
  return editor;
});
