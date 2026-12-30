/*
 * The Advanced template's native entry ships as plain ESM (po-build emits no declarations for a
 * native half), so the bundled default is typed here by its contract.
 */
declare module '@agimon-ai/po-template-advanced/extensions/native' {
  import type { WebPluginDefinition } from '@agimon-ai/po-core/native';

  export const nativePlugin: WebPluginDefinition;
}
