import type { PoHeadlessEventName, PoHeadlessHook, PoHeadlessTool } from '@agimon-ai/po-core/headless';

import type { VoiceSessionRoot } from './session';

/** The Voice server's hook for `event`; each routed hook file names the one it registers. */
export function voiceHook<TEvent extends PoHeadlessEventName>(voice: VoiceSessionRoot, event: TEvent) {
  const hook = voice.hooks.find((candidate) => candidate.event === event);
  if (hook === undefined) throw new Error(`Voice server has no ${event} hook.`);
  return hook as PoHeadlessHook & { readonly event: TEvent };
}

/** The Voice server's tool named `name`; each routed tool file names the one it registers. */
export function voiceTool(voice: VoiceSessionRoot, name: string): PoHeadlessTool {
  const tool = voice.tools.find((candidate) => candidate.name === name);
  if (tool === undefined) throw new Error(`Voice server has no ${name} tool.`);
  return tool;
}

/** The single entry of a surface list the Voice server always builds with exactly one entry. */
export function only<T>(values: readonly T[], what: string): T {
  const [value] = values;
  if (value === undefined || values.length !== 1) throw new Error(`Voice server must build exactly one ${what}.`);
  return value;
}
