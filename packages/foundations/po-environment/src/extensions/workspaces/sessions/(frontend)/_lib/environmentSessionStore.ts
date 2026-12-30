import { defineHostStore, defineSessionStore, type WebPluginRuntime } from '@agimon-ai/po-core/web';

import { createEnvironmentSession } from './environmentSwitch';
export const environment = createEnvironmentSession(defineHostStore, defineSessionStore);
export const { environmentChannel } = environment;
export const environmentDialog = defineHostStore<{
  sessionId: string;
  focus?: HTMLElement;
  canInteract: boolean;
  manage?: (environmentId: string) => void;
} | null>(null);

export function startEnvironmentRuntime(runtime: WebPluginRuntime) {
  const key = 'po.environment.switch.v1';
  const stop = environment.startEnvironmentRuntime({
    ...runtime,
    environmentSwitchRecovery: {
      read: () => globalThis.localStorage.getItem(key),
      write: (value) =>
        value === '[]' ? globalThis.localStorage.removeItem(key) : globalThis.localStorage.setItem(key, value),
    },
  });
  return () => {
    stop();
    environmentDialog.reset();
  };
}
