import type { PoCodemodeNamespace } from '@agimon-ai/po-core/codemode';

// Summaries, member names and first doc sentences copied from the real namespaces; signatures are shortened
// because ranking reads only names and docs. Refresh when a namespace's declarations change materially.
const MEMBERS: Readonly<Record<string, { summary: string; members: Readonly<Record<string, string>> }>> = {
  autocompact: {
    summary: 'Recover compaction notes and checkpoints or anchor messages on this session branch.',
    members: {
      status: 'Inspect cycle, phase, latest note and anchor budget.',
      list: 'Search active-branch compaction notes newest first by literal text. Limit 1-100.',
      read: 'Read a note by entryId, in UTF-16 units. Limit 1-16000.',
      anchors: 'Inspect active anchors and optionally recent eligible message previews. Candidate limit 1-50.',
      anchor: 'Main agent outside Plan only: preserve an eligible message on this branch.',
      unanchor: 'Main agent outside Plan only: remove an active anchor.',
    },
  },
  browser: {
    summary:
      'Live browser for this session: launch, snapshot, click, fill, navigate, screenshot (pass the result to image()), plus browser.page for Playwright calls the methods do not cover. pageId and browserId default to the current page.',
    members: {
      page: "This session's current page.",
      context: '',
      pages: 'Pages this session owns.',
      closeOwnedPages: "Closes this session's pages without closing a shared browser or profile.",
      click: 'Text.',
      fill: 'Text.',
      type: 'Text.',
      select: '',
      hover: '',
      drag: '',
      pressKey: '',
      inspectElement: 'JSON text: Browser.InspectElementResult',
      uploadFile: '',
      navigate: '',
      goBack: '',
      goForward: '',
      reload: '',
      resolveLocator: 'JSON text: Browser.ResolveLocatorResult',
      waitFor: '',
      snapshot: 'Text.',
      screenshot: '',
      pdf: 'Text.',
      download: 'JSON text: Browser.DownloadResult',
      listPages: 'JSON text: Browser.ListPagesResult',
      newPage: 'JSON text: Browser.NewPageResult',
      selectPage: 'JSON text: Browser.SelectPageResult',
      closePage: 'JSON text: Browser.ClosePageResult',
      handleDialog: 'JSON text: Browser.HandleDialogResult',
      listNetworkRequests: 'JSON text: Browser.ListNetworkRequestsResult',
      getNetworkRequest: 'JSON text: Browser.NetworkRequestResult',
      replayCapturedRequest: 'JSON text: Browser.ReplayCapturedRequestResult',
      listConsoleMessages: 'JSON text: Browser.ListConsoleMessagesResult',
      evaluateScript: 'Text.',
      emulate: 'JSON text: Browser.EmulateResult',
      resizePage: 'JSON text: Browser.ResizePageResult',
      expect: 'JSON text: Browser.ExpectResult',
      startRecording: 'JSON text: Browser.RecordingStartedResult',
      stopRecording: 'JSON text: Browser.RecordingStoppedResult',
      startTrace: 'JSON text: Browser.TraceStartedResult',
      stopTrace: 'JSON text: Browser.TraceStoppedResult',
      listProfiles: 'JSON text: Browser.ListProfilesResult',
      createProfile: 'JSON text: Browser.Profile',
      deleteProfile: 'JSON text: Browser.DeleteProfileResult',
      saveProfileState: 'JSON text: Browser.SaveProfileStateResult',
      launch: 'JSON text: Browser.LaunchResult',
      close: 'JSON text: Browser.CloseResult',
    },
  },
  lint: {
    summary:
      'Architectural review: check explicit files, show patterns, review queued changes, inspect coverage, and hot reload rules.',
    members: {
      check: '',
      patterns: '',
      reviewPending: '',
      status: '',
      reload: 'Re-reads vibe-lint config and rule plugins from disk now, then re-tracks reviewed files.',
    },
  },
  mcp: {
    summary:
      'Session MCP tools by exact server and tool name: mcp.server.tool(args), or mcp.call(server, tool, args). Pass results to image() for images. A tool with an MCP App shows its App on the call.',
    members: {
      call: '',
      'cloudflare-observability.workers_list': 'cloudflare-observability/workers_list: List all Workers.',
      'cloudflare-observability.workers_get_worker': 'cloudflare-observability/workers_get_worker: Get a Worker.',
    },
  },
  dynamicWorkflow: {
    summary:
      'Tracked Mastra workflows: then, parallel, branch and bounded foreach, with live child-agent transcripts in Activity.',
    members: {
      resume: '',
      createStep: '',
      createWorkflow: '',
      agent:
        'Main agent only, inside a running createStep execute callback: runs the task in an unattended child session with its own selection and returns its final reply.',
      z: 'Zod 3 API (zod/v3).',
    },
  },
  tasks: {
    summary:
      'The session task graph: tasks.snapshot() reads it, tasks.upsert/delete/clear change it, tasks.assign/cancel hand tasks to background subagents. Use it to track multi-step work.',
    members: {
      snapshot: 'The whole task graph, tombstones included.',
      list: "The graph with tasks filtered like the task tool's list: tombstones only with includeDeleted.",
      upsert: 'Create or change tasks, applied in array order.',
      delete: 'Tombstone one task.',
      clear: 'Remove every task except standing work, which keeps its history.',
      assign: 'Hand ready tasks to background subagents.',
      cancel: "Cancel a task's running delegation.",
    },
  },
  canvas: {
    summary:
      'Create, read and edit *.canvas.json boards (workspace, artifact:<path>, or temporary:<path>) that connect artifacts, stories, frames and notes with labeled link, flow and sequence edges; outline, add, update, remove, connect and preview nodes, reply to comment threads, and export a board, nodes or an area to PNG.',
    members: {
      create: 'New board; 409 when the file exists.',
      read: '',
      outline: 'Nodes and edges without layout, plus ordered chains of sequence edges.',
      addNodes: 'Missing ids are generated and missing positions go on a grid right of the board.',
      updateNode: 'Replaces the given fields; null removes label, ref, text, data or size.',
      removeNodes: 'Also removes every edge touching them; comment threads on them move to a board point.',
      connect: "kind defaults to 'link'.",
      disconnect: 'By edge ids, or every edge from source to target.',
      preview: "Up to 50 nodes; a node that cannot be shown answers kind 'unavailable'.",
      reply: 'Answer a comment thread the person asked about (outline lists open threads).',
      exportImage:
        'Render to PNG without opening the board: the whole board, nodeIds, or a board-coordinate area (not both).',
    },
  },
  logsink: {
    summary:
      'Read captured log issues, metrics, traces and search results. Defaults to this session; explicit bounded history supports workflow analysis. Read-only, never manages the collector.',
    members: {
      status: 'Retained storage availability, not proof that the collector is capturing now.',
      search: 'Scoped structured query or FTS search.',
      agentIssues: 'Pages deduplicated incidents, not scan coverage.',
      trace: 'A bounded trace page, filtered within scope before retrieval.',
      stats: 'Pages counts by level, service, agent, workflow, job or signal.',
      services: 'Services that have retained records within scope, alphabetically paged.',
      metrics: 'Captured usage and tool turn costs, not exclusive per-tool token shares.',
    },
  },
};

function declarations(name: string, members: Readonly<Record<string, string>>): string {
  const lines: string[] = [];
  let server: string | undefined;
  for (const [path, doc] of Object.entries(members)) {
    const [head, tool] = path.split('.');
    if (tool === undefined && server !== undefined) {
      lines.push('  };');
      server = undefined;
    }
    if (tool !== undefined && server !== head) {
      if (server !== undefined) lines.push('  };');
      lines.push(`  readonly "${head}": {`);
      server = head;
    }
    lines.push(`  ${doc ? `/** ${doc} */ ` : ''}${tool ?? head}(input?: unknown): unknown;`);
  }
  if (server !== undefined) lines.push('  };');
  return `declare const ${name}: {\n${lines.join('\n')}\n};`;
}

/** The real namespaces the benchmark searches, in registry order. */
export const REAL_NAMESPACES: readonly PoCodemodeNamespace[] = Object.entries(MEMBERS).map(([name, entry]) => ({
  name,
  summary: entry.summary,
  declarations: declarations(name, entry.members),
  bind: () => ({}),
}));
