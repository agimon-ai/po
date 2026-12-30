import type { ModelContext, ModelContextTool, WebPluginRuntime } from '@agimon-ai/po-core/web';
import { describe, expect, it, vi } from 'vitest';

import { publishAuthorCanvasTypes } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorCanvasTypes';
import { authorProfilesForDocument } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorProfiles';
import { AuthorRuntime } from '../../src/extensions/workspaces/sessions/(frontend)/_lib/authorRuntime';
import nativeSlot from '../../src/extensions/workspaces/sessions/(frontend)/slot/canvas-type.native';
import webSlot from '../../src/extensions/workspaces/sessions/(frontend)/slot/canvas-type.web';
import { type AuthorCanvasTypeContribution, parseAuthorCanvasTypeContribution } from '../../src/types/authorCanvasType';
import { authorKindForPath } from '../../src/types/authorKind';

function runtime() {
  const tools = new Map<string, ModelContextTool>();
  const modelContext: ModelContext = {
    registerTool(tool, options) {
      tools.set(tool.name, tool);
      options.signal.addEventListener('abort', () => {
        if (tools.get(tool.name) === tool) tools.delete(tool.name);
      });
    },
    async getTools() {
      return [...tools.values()];
    },
    async executeTool(name, input, options) {
      const tool = tools.get(name);
      if (tool === undefined) throw new Error('missing tool');
      return tool.execute(input, options);
    },
    addEventListener() {},
    removeEventListener() {},
  };
  const pluginRuntime: WebPluginRuntime = {
    sendSessionFrame() {},
    sendHubFrame() {},
    invokeServerMethod: async () => undefined,
    onHubConnected: () => () => undefined,
    acquireModelContext: async () => ({ kind: 'simulator', modelContext }),
  };
  return { author: new AuthorRuntime(pluginRuntime), tools };
}

const ids = (profiles: readonly { id: string }[]): readonly string[] => profiles.map((profile) => profile.id);

function diagramFill(execute = vi.fn(async (input: unknown) => ({ echoed: input }))): AuthorCanvasTypeContribution {
  return {
    version: 1,
    type: 'diagram',
    match: (path) => path.toLowerCase().endsWith('.diagram'),
    tools: [
      {
        name: 'diagram_add_node',
        description: 'Add one node to the open diagram.',
        inputSchema: { type: 'object', properties: { label: { type: 'string' } }, required: ['label'] },
        execute,
      },
    ],
  };
}

describe('the author.canvas-type slot', () => {
  it('declares one data slot on web and native behind the same gate', () => {
    expect(webSlot.slot).toBe('author.canvas-type');
    expect(nativeSlot.slot).toBe('author.canvas-type');
    const fill = diagramFill();
    expect(webSlot.parse?.(fill)).toBe(fill);
    expect(nativeSlot.parse?.(fill)).toBe(fill);
  });

  it('accepts an optional panel component', () => {
    const fill = { ...diagramFill(), panel: () => null };
    expect(parseAuthorCanvasTypeContribution(fill)).toBe(fill);
  });

  it("brings a matching fill's tools to the runtime for a .diagram canvas, bound to that canvas", async () => {
    const execute = vi.fn(async (input: unknown) => ({ echoed: input }));
    const fill = diagramFill(execute);
    const profiles = authorProfilesForDocument('s1', 'docs/x.diagram', authorKindForPath('docs/x.diagram'), [fill]);
    // An opaque path keeps its built-in grid tools; the plugin profile joins them.
    expect(profiles.map((profile) => profile.id)).toEqual(['author.viewport.media', 'author.canvas-type.diagram']);

    const { author, tools } = runtime();
    await author.replaceProfiles(profiles);
    expect([...tools.values()].map((tool) => tool.description)).toContain('Add one node to the open diagram.');
    await expect(author.execute('diagram_add_node', { label: 'Start' }, new AbortController().signal)).resolves.toEqual(
      { echoed: { label: 'Start' } },
    );
    expect(execute).toHaveBeenCalledWith({ label: 'Start' }, expect.any(AbortSignal), {
      sessionId: 's1',
      path: 'docs/x.diagram',
    });
  });

  it('adds the tools beside the built-in ones and leaves paths it does not match alone', () => {
    const fill = { ...diagramFill(), match: (path: string) => path.endsWith('.md') };
    const ids = authorProfilesForDocument('s1', 'notes.md', 'markdown', [fill]).map((profile) => profile.id);
    expect(ids).toEqual(['author.viewport.text', 'author.canvas-type.diagram']);
    expect(authorProfilesForDocument('s1', 'notes.txt', 'text', [diagramFill()]).map((profile) => profile.id)).toEqual([
      'author.viewport.text',
    ]);
  });

  it('reads the fills the panel published for a canvas opened outside it', () => {
    publishAuthorCanvasTypes('published', [{ pluginId: 'diagrams', id: 'diagram', order: 0, data: diagramFill() }]);
    expect(ids(authorProfilesForDocument('published', 'x.diagram', 'opaque'))).toContain('author.canvas-type.diagram');
    expect(ids(authorProfilesForDocument('other', 'x.diagram', 'opaque'))).not.toContain('author.canvas-type.diagram');
  });

  it('treats a throwing match as no match and warns once per type', () => {
    const warn = vi.spyOn(console, 'warn').mockImplementation(() => undefined);
    const fill = {
      ...diagramFill(),
      type: 'broken',
      match: () => {
        throw new Error('boom');
      },
    };
    expect(ids(authorProfilesForDocument('s1', 'x.diagram', 'opaque', [fill]))).toEqual(['author.viewport.media']);
    expect(ids(authorProfilesForDocument('s1', 'y.diagram', 'opaque', [fill]))).toEqual(['author.viewport.media']);
    expect(warn).toHaveBeenCalledTimes(1);
    warn.mockRestore();
  });

  it('still lets AuthorRuntime refuse a profile that slipped past the gate', async () => {
    const fill = diagramFill();
    const bad = { ...fill, tools: [{ ...fill.tools[0]!, name: 'Bad-Name' }] };
    const { author } = runtime();
    await expect(author.replaceProfiles(authorProfilesForDocument('s1', 'x.diagram', 'opaque', [bad]))).rejects.toThrow(
      /Invalid Author tool name/u,
    );
  });

  it.each([
    ['a non-object', 'diagram'],
    ['another version', { ...diagramFill(), version: 2 }],
    ['an uppercase type', { ...diagramFill(), type: 'Diagram' }],
    ['a missing match', { ...diagramFill(), match: undefined }],
    ['missing tools', { ...diagramFill(), tools: undefined }],
    ['a bad tool name', { ...diagramFill(), tools: [{ ...diagramFill().tools[0]!, name: 'Add Node' }] }],
    ['a tool without execute', { ...diagramFill(), tools: [{ ...diagramFill().tools[0]!, execute: undefined }] }],
    ['duplicate tool names', { ...diagramFill(), tools: [diagramFill().tools[0]!, diagramFill().tools[0]!] }],
    ['a panel that is not a component', { ...diagramFill(), panel: 'VideoPanel' }],
    [
      'more than 15 tools',
      {
        ...diagramFill(),
        tools: Array.from({ length: 16 }, (_, index) => ({ ...diagramFill().tools[0]!, name: `tool_${index}` })),
      },
    ],
  ])('rejects a fill with %s', (_label, input) => {
    expect(parseAuthorCanvasTypeContribution(input)).toBeNull();
  });
});
