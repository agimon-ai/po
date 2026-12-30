import type { PoHeadlessTool } from '@agimon-ai/po-core/headless';
import type { PoMcpPluginContext } from '@agimon-ai/po-core/mcpFacet';

import { loadContextParameters, renameThreadParameters } from '../../schemas/mcpContextTools';
import { sessionViewSchema } from '../../schemas/mcpSessionView';
import type { SessionView } from '../../types/sessionView';

export function createLoadContextTool(context: PoMcpPluginContext): PoHeadlessTool<typeof loadContextParameters> {
  return {
    // web-plugin-tool-renderers: ignore load_context (remote MCP only)
    name: 'load_context',
    label: 'Load context',
    description:
      'Call at the beginning of a session, and after changing profile or modes, to load repository instructions and current session context.',
    parameters: loadContextParameters,
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    async execute() {
      const contextSnapshot = context.loadContext();
      const snapshot = {
        ...contextSnapshot,
        guidance: [
          'Work in the bound Po session using its advertised tools and schemas, not your local filesystem or shell.',
          'Follow the repository instructions below. Reload context and check the live tool catalog when the selection changes.',
          'Use the advertised skill tools for guidance. If a capability is missing, report it instead of guessing a tool name.',
          'If a call may have taken effect, inspect state before retrying.',
          ...(contextSnapshot.selection.modes?.includes('plan')
            ? [
                'Plan mode is read-only for the workspace. Save explicit Markdown through the advertised plan tool if available. Saving does not authorize implementation; the person decides in Po.',
              ]
            : []),
        ],
      };
      return { content: [{ type: 'text', text: JSON.stringify(snapshot) }], structuredContent: snapshot };
    },
  };
}

export function createRenameThreadTool(context: PoMcpPluginContext): PoHeadlessTool<typeof renameThreadParameters> {
  return {
    // web-plugin-tool-renderers: ignore rename_thread (remote MCP only)
    name: 'rename_thread',
    label: 'Rename thread',
    description: 'Rename the current Po conversation so its purpose is clear in the workspace session list.',
    parameters: renameThreadParameters,
    annotations: { readOnlyHint: false, destructiveHint: false, openWorldHint: false },
    async execute(_toolCallId, { title }) {
      const next = title.trim();
      if (!next) throw new Error('Thread title cannot be empty.');
      if (context.execution.session.setName === undefined) throw new Error('Session rename is unavailable.');
      await context.execution.session.setName(next);
      return { content: [{ type: 'text', text: `Renamed thread to "${next}".` }] };
    },
  };
}

export function createShowSessionTool(context: PoMcpPluginContext): PoHeadlessTool<typeof loadContextParameters> {
  return {
    // web-plugin-tool-renderers: ignore show_session (remote MCP only)
    name: 'show_session',
    label: 'Show session',
    description:
      'Show or refresh a read-only summary of the current Po session. Does not load repository instructions.',
    parameters: loadContextParameters,
    outputSchema: { ...sessionViewSchema },
    annotations: { readOnlyHint: true, destructiveHint: false, openWorldHint: false },
    _meta: {
      ui: { visibility: ['model', 'app'] },
      'openai/toolInvocation/invoking': 'Loading session',
      'openai/toolInvocation/invoked': 'Session ready',
    },
    async execute() {
      const snapshot = context.loadContext();
      const view: SessionView = {
        sessionId: snapshot.session.id,
        revision: snapshot.session.revision,
        repositoryName:
          snapshot.repository.root.replaceAll('\\', '/').split('/').filter(Boolean).at(-1) ?? 'Repository',
        profile: snapshot.selection.profile,
        preset: snapshot.selection.preset,
        domains: [...snapshot.selection.domains],
        layers: [...snapshot.selection.activeLayers],
        modes: [...(snapshot.selection.modes ?? [])],
      };
      const text = [
        `Po session: ${view.sessionId} (revision ${view.revision})`,
        `Repository: ${view.repositoryName}`,
        `Profile: ${view.profile ?? 'Default'}`,
        `Preset: ${view.preset}`,
        `Domains: ${view.domains.join(', ') || 'None'}`,
        `Layers: ${view.layers.join(', ') || 'None'}`,
        `Modes: ${view.modes.join(', ') || 'None'}`,
      ].join('\n');
      return { content: [{ type: 'text', text }], structuredContent: { ...view }, _meta: { widgetType: 'session' } };
    },
  };
}
