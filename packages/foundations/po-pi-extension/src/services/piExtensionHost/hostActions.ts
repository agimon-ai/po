import { assertPackageEntryType } from '@agimon-ai/po-core/piExtensionSupport';
import { contextUsageOf } from '@agimon-ai/po-core/piExtensionSupport';
import type { AgentMessage } from '@agimon-ai/po-core/piExtensionSupport';
import { type ExtensionActions, type ExtensionContextActions, type ToolInfo } from '@earendil-works/pi-coding-agent';

import { type PiExtensionHostState } from './hostState';

export function createHostActions(host: PiExtensionHostState) {
  const { options, runtime, report, activeTools, isMutationFenced, deliverMessage } = host;

  const actions: ExtensionActions = {
    sendMessage: (message, sendOptions) => {
      if (isMutationFenced()) return;
      const custom: Extract<AgentMessage, { role: 'custom' }> = {
        role: 'custom',
        customType: message.customType,
        // Untyped extensions can pass missing content; Pi normalizes it at the same point.
        content: message.content ?? [],
        display: message.display,
        ...(message.details === undefined ? {} : { details: message.details }),
        timestamp: Date.now(),
      };
      void deliverMessage(custom, sendOptions).catch((error: unknown) => report('send_message', error));
    },
    sendUserMessage: (content, sendOptions) => {
      if (isMutationFenced()) return;
      const deliver = async (): Promise<void> => {
        if (isMutationFenced()) return;
        if (host.currentOperation === 'run' && sendOptions?.deliverAs === undefined)
          throw new Error('sendUserMessage during streaming requires deliverAs: steer or followUp');
        const text =
          typeof content === 'string'
            ? content
            : content
                .filter((part) => part.type === 'text')
                .map((part) => part.text)
                .join('\n');
        if (sendOptions?.expandPromptTemplates && (await runtime.dispatchCommand(text))) return;
        const message: Extract<AgentMessage, { role: 'user' }> = { role: 'user', content, timestamp: Date.now() };
        const submission = await runtime.submitInternalMessage(
          message,
          sendOptions?.deliverAs === 'steer' ? 'steer' : 'followUp',
        );
        void submission.settled.catch((error: unknown) => report('send_user_message', error));
      };
      void deliver().catch((error: unknown) => report('send_user_message', error));
    },
    appendEntry: (customType, data) => {
      if (isMutationFenced()) return;
      assertPackageEntryType(customType);
      void runtime.appendCustomEntry(customType, data).catch((error: unknown) => report('append_entry', error));
    },
    // ponytail: PiExtensionRuntime does not yet persist out-of-band usage entries; wire when harness adds appendUsage.
    appendUsage: () => {},
    setSessionName: (name) => {
      if (isMutationFenced()) return;
      void runtime.setName(name).catch((error: unknown) => report('set_session_name', error));
    },
    // Harness SessionMetadata carries no display name, and Pi allows this to be absent.
    getSessionName: () => undefined,
    getSettings: () => options.settings.getSettings(),
    setLabel: (entryId, label) => {
      if (isMutationFenced()) return;
      void runtime
        .setLabel(host.sessionSync?.toHarnessId(entryId) ?? entryId, label)
        .catch((error: unknown) => report('set_label', error));
    },
    getActiveTools: () => activeTools().map((tool) => tool.name),
    getAllTools: (): ToolInfo[] =>
      host.registered.map((tool) => ({
        name: tool.definition.name,
        description: tool.definition.description,
        parameters: tool.definition.parameters,
        exposure: tool.definition.exposure ?? 'direct',
        ...(tool.definition.promptGuidelines === undefined
          ? {}
          : { promptGuidelines: tool.definition.promptGuidelines }),
        sourceInfo: tool.sourceInfo,
      })),
    // Backs PO_TOOL_SURFACE_SERVICE, which is the only way a Pi extension can hide its own
    // tools. Throwing here left every restriction inert and leaked mode-gated tools such as
    // narrate into sessions whose mode was off.
    setActiveTools: (names) => {
      if (isMutationFenced()) return;
      const known = new Set(host.registered.map((tool) => tool.definition.name));
      host.activeNames = new Set(names.filter((name) => known.has(name)));
      if (!host.shuttingDown) options.onActiveToolsChanged?.();
    },
    // The session owns the merged Pi and package surface. Replacing the runtime tools with Pi
    // tools alone would drop every package tool, so a refresh goes through the same rebuild.
    refreshTools: () => {
      if (isMutationFenced()) return;
      if (!host.shuttingDown) options.onActiveToolsChanged?.();
    },
    getCommands: () => [],
    setModel: async (model) => {
      if (isMutationFenced()) return false;
      await runtime.setModel({ provider: model.provider, id: model.id });
      return true;
    },
    getThinkingLevel: () => options.getThinkingLevel(),
    setThinkingLevel: (level) => {
      if (isMutationFenced()) return;
      void runtime.setThinkingLevel(level).catch((error: unknown) => report('set_thinking_level', error));
    },
  };

  const contextActions: ExtensionContextActions = {
    getModel: () => options.getModel(),
    getScopedModels: () => [],
    // Mirrors the server's own readState: a tree navigation is not a turn, so it does not
    // make the agent busy.
    isIdle: () => host.currentOperation !== 'run' && host.currentOperation !== 'compaction',
    isProjectTrusted: () => true,
    getSignal: () => undefined,
    abort: () => {
      void runtime.abort().catch((error: unknown) => report('abort', error));
    },
    // Queued writes are excluded. An extension's own deferred append is not a message the
    // model is waiting on, and counting it would stall every extension that waits for a
    // quiet queue before acting.
    hasPendingMessages: () => host.nativeQueuedMessages > 0 || host.retainedQueuedMessages > 0,
    shutdown: () => {
      runtime.stop();
    },
    getContextUsage: () => {
      const model = options.getModel();
      return contextUsageOf(host.contextTokens, model?.contextWindow, host.servedWindow, model);
    },
    compact: () => {
      void runtime.compact().catch((error: unknown) => report('compact', error));
    },
    getSystemPrompt: () => '',
  };

  return { actions, contextActions };
}
