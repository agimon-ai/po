import type { FileSystem } from '@agimon-ai/po-agent/env';
import type { Context } from '@agimon-ai/po-contract/context';

export { NATIVE_TOOL_EFFECTS } from './effects';

export interface NativeToolFactoryOptions {
  fs?: FileSystem;
  context?: Context;
  onRead?: (bytes: number, family?: 'read' | 'edit' | 'grep', refused?: boolean) => void;
}

/** Pi's built-in coding tools run on the host filesystem, so the edge grants none by name. */
export const NATIVE_TOOL_FACTORIES: Readonly<Record<string, (cwd: string) => unknown>> = {};
export function createNativeToolFactories(_options: NativeToolFactoryOptions) {
  return NATIVE_TOOL_FACTORIES;
}
