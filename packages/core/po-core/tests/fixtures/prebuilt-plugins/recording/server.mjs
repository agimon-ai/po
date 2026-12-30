// Frozen Phase 0 compatibility fixture. Do not regenerate: this is the shape po-build emitted on
// 2026-12-11 (see packages/default/po-read/dist/extensions/server.mjs) and must keep loading unchanged.
import {
  asContribution,
  defineCommand,
  defineEffectServerPlugin,
  defineHook,
  defineTool,
  gateAt,
} from '@agimon-ai/po-core/pluginAbi';
//#region src/extensions/workspaces/sessions/(backend)/tool/recording_tool.ts
var recording_tool_default = defineTool({
  name: 'recording_tool',
  description: 'Records its input.',
  parameters: { type: 'object', properties: { value: { type: 'string' } }, required: ['value'] },
  execute: async (input) => ({ content: [{ type: 'text', text: `recorded ${input.value}` }] }),
});
//#endregion
//#region src/extensions/workspaces/sessions/(backend)/command/recording_command.ts
var recording_command_default = defineCommand({
  name: 'recording_command',
  description: 'Records its arguments.',
  execute: async () => undefined,
});
//#endregion
//#region src/extensions/workspaces/sessions/(backend)/hook/operation_before.ts
var operation_before_default = defineHook({
  event: 'operation_before',
  name: 'recording_hook',
  description: 'Adds a note.',
  handle: () => ({ notes: ['recorded'] }),
});
//#endregion
//#region generated/server.ts
const serverPlugin = defineEffectServerPlugin({
  name: '@test/prebuilt-recording',
  session: {
    roots: [],
    contributions: {
      tools: [gateAt()(asContribution(recording_tool_default))],
      commands: [gateAt()(asContribution(recording_command_default))],
      hooks: [gateAt()(asContribution(operation_before_default))],
    },
  },
});
//#endregion
export { serverPlugin as default, serverPlugin };
