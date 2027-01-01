import { getOrThrow, pathExists } from '@agimon-ai/po-core/platform';
import { Effect } from 'effect';

import { librarySourceOf } from '../workflowLibrary';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import { createDefinitionEngine } from '../workspaceEngine';
import type { DiscoveryCall, DefinitionCall } from '../workspaceEngine/type';
/** Standalone parser consumers can run outside a mounted server scope. */
export function definitionEngine(runtime: WorkflowRuntimeContext) {
  return runtime.definitions ?? createDefinitionEngine();
}
function reads({ cwd, fs, workflowSignal, ioContext }: WorkflowRuntimeContext) {
  const signal = workflowSignal ?? ioContext.abortSignal ?? new AbortController().signal;
  return { cwd, signal, readText: async (path: string) => getOrThrow(await fs.readTextFile(path, ioContext)) };
}
export function definitionCall(runtime: WorkflowRuntimeContext, onGithubSha: () => Promise<void>): DefinitionCall {
  const { fs, ioContext, library } = runtime;
  return {
    ...reads(runtime),
    exists: (path) => pathExists(fs, path, ioContext),
    isStored: (path) => librarySourceOf(path, library) !== undefined,
    onGithubSha,
  };
}
export function discoveryCall(runtime: WorkflowRuntimeContext): DiscoveryCall {
  const { fs, ioContext } = runtime;
  return {
    ...reads(runtime),
    listDir: async (path) => getOrThrow(await (fs.listDirKinds?.(path, ioContext) ?? fs.listDir(path, ioContext))),
    ...(runtime.invocation && {
      warnLibraryFailure: async (source: string, reason: string) => {
        await runtime.invocation!.runExit(
          Effect.logWarning('Skipping unavailable workflow library', { source, reason }),
        );
      },
    }),
  };
}
