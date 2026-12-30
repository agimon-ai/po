import { defineHostStore, type WebPluginRuntime } from '@agimon-ai/po-core/native';

export const settingsRuntime = defineHostStore<WebPluginRuntime['invokeServerMethod'] | undefined>(undefined);

export function startSettingsRuntime(runtime: WebPluginRuntime): () => void {
  const invoke: WebPluginRuntime['invokeServerMethod'] = (call) => runtime.invokeServerMethod(call);
  settingsRuntime.update(() => invoke);
  return () => settingsRuntime.update((current) => (current === invoke ? undefined : current));
}
