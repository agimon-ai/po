import { Effect, Layer } from 'effect';

import { WorkflowNativeTerminal as WorkflowNativeTerminalTag, WorkflowRuntimeEnv } from '../workflowLayers';
import type { WorkflowRuntimeContext } from '../workflowRuntime/type';
import type { NativeTerminalDependencies, NativeTerminalSpawnInput, WorkflowNativeTerminal } from './types';

/** Portable facade. The injected host owns RMUX and its native process handles. */
export class NativeTerminalService implements WorkflowNativeTerminal {
  private readonly terminal: WorkflowNativeTerminal;

  constructor(runtime: WorkflowRuntimeContext, dependencies: NativeTerminalDependencies = {}) {
    this.terminal = runtime.workflowHost.createTerminal(dependencies);
  }

  available() {
    return this.terminal.available();
  }
  spawn(input: NativeTerminalSpawnInput) {
    return this.terminal.spawn(input);
  }
  isHosted(runKey: string) {
    return this.terminal.isHosted(runKey);
  }
  exitOf(runKey: string) {
    return this.terminal.exitOf(runKey);
  }
  ended(runKey: string) {
    return this.terminal.ended(runKey);
  }
  viewerCount(runKey: string) {
    return this.terminal.viewerCount(runKey);
  }
  attach(runKey: string, columns: number, rows: number) {
    return this.terminal.attach(runKey, columns, rows);
  }
  kill(runKey: string) {
    return this.terminal.kill(runKey);
  }
  killRunPanes(runId: string | undefined, paneRefs: readonly string[]) {
    return this.terminal.killRunPanes(runId, paneRefs);
  }
  disposeAll() {
    return this.terminal.disposeAll();
  }
}

export const makeNativeTerminalLayer = (dependencies: NativeTerminalDependencies = {}) =>
  Layer.effect(
    WorkflowNativeTerminalTag,
    Effect.gen(function* () {
      return new NativeTerminalService(yield* WorkflowRuntimeEnv, dependencies);
    }),
  );

export const WorkflowNativeTerminalLayer = makeNativeTerminalLayer();
