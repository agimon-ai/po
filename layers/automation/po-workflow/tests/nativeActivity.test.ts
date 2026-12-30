import { fileURLToPath } from 'node:url';

import { scanExtensions, resolveTarget, renderNativeEntry } from '@agimon-ai/po-build';
import { bindNativeByteCodec } from '@agimon-ai/po-core/native';
import { describe, expect, expectTypeOf, it, vi } from 'vitest';

const WORKSPACE = 'repo';
const RUN_KEY = 'run';
const OWNER_SESSION = 'parent';
const STEP_PANE = '%7';

const transport = vi.hoisted(() => vi.fn());
vi.mock('@agimon-ai/po-core/native', async (original) => ({
  ...(await original<typeof import('@agimon-ai/po-core/native')>()),
  nativeApiTransport: transport,
}));

import type { api } from '../generated/client.native';
import type { WorkflowScreenEvent, WorkflowArtifactContentResponse } from '../src/types/webWorkflowTerminal';

it('preserves exact generated finite screen and artifact response types', () => {
  expectTypeOf<
    Extract<Awaited<ReturnType<typeof api.host.snapshot>>, { ok: true }>['data']
  >().toEqualTypeOf<WorkflowScreenEvent>();
  expectTypeOf<
    Extract<Awaited<ReturnType<typeof api.host.artifact>>, { ok: true }>['data']
  >().toEqualTypeOf<WorkflowArtifactContentResponse>();
});

it('reads a finite pane screen through the owning session and sealed transport', async () => {
  const { bindSessionApiWorkspace } = await import('@agimon-ai/po-core/web');
  bindSessionApiWorkspace((sessionId) => (sessionId === OWNER_SESSION ? 'owner' : undefined));
  const { readScreen } = await import('../src/extensions/workspaces/sessions/(frontend)/_lib/terminalApi.native');
  const frame = {
    lines: ['\\u001b[32mhello'],
    capabilities: { readable: true, writable: false, resizable: false },
    ended: true,
  };
  transport.mockResolvedValueOnce(Response.json(frame));
  const signal = new AbortController().signal;
  expect(await readScreen(WORKSPACE, RUN_KEY, OWNER_SESSION, STEP_PANE, signal)).toEqual(frame);
  expect(transport).toHaveBeenLastCalledWith(
    '/api/workspaces/owner/sessions/parent/plugins/workflow/runs/repo/run/screen?step=%257',
    { signal },
  );
  transport.mockResolvedValueOnce(Response.json({ error: 'not owned' }, { status: 403 }));
  await expect(readScreen(WORKSPACE, RUN_KEY, OWNER_SESSION, STEP_PANE, signal)).rejects.toThrow('not owned');
  transport.mockResolvedValueOnce(Response.json({ lines: [4], capabilities: {} }));
  await expect(readScreen(WORKSPACE, RUN_KEY, OWNER_SESSION, STEP_PANE, signal)).rejects.toThrow('invalid screen');
});

describe('native Activity contribution identity', () => {
  it('keeps its group, slot and package identity on the strict native target', async () => {
    const packageDir = fileURLToPath(new URL('../', import.meta.url));
    const graph = scanExtensions({ packageDir });
    const target = resolveTarget(graph, 'native');
    expect(target.contributions.every(({ entry }) => entry.platform === 'native')).toBe(true);
    const source = renderNativeEntry(target, {
      packageName: '@agimon-ai/po-workflow',
      pluginId: 'workflows',
      root: 'src/extensions',
      entryDir: 'generated',
    });
    expect(source).toContain('activity.workflows');
    expect(source).toContain('/dock/workflow.native');
    expect(source).toContain('get dockFaces()');
    expect(source).toContain("via({ id: 'workflow' }, dockWorkflow)");
    expect(source).toContain("name: 'workflows'");
    expect(source).toContain("id: 'workflows'");
  });
});

it('sends the existing launch command and focuses the arrived run without replacing its identity', async () => {
  const { vi } = await import('vitest');
  const { workflows, requestLaunch, workflowRunsChannel } =
    await import('../src/extensions/workspaces/sessions/(frontend)/_lib/workflowsStore.native');
  const { workflowLaunchLine } = await import('../src/extensions/workspaces/sessions/(frontend)/_lib/launchLine');
  const send = vi.fn();
  workflows.reset();
  const line = workflowLaunchLine({ workflow: 'Review code', inputs: { branch: 'main' }, prompt: 'Check the change' });
  requestLaunch(send, 's', line, '/workflows/review.yaml');
  expect(send).toHaveBeenCalledWith('s', {
    type: 'prompt',
    message: '/workflow-launch "Review code" branch=main -- Check the change',
  });
  workflowRunsChannel.apply('s', workflowRunsChannel.parse({ runs: [{ workspace: 'w', runKey: 'r' }] })!);
  expect(workflows.select(workflows.store.state, 's').focusedRun).toBe('w/r');
  expect(workflows.select(workflows.store.state, 's').pendingLaunch).toBeUndefined();
  workflows.reset();
});

it('drains bounded base64 UTF-8 snapshots with advancing byte cursors', async () => {
  const { finiteScreenReader } =
    await import('../src/extensions/workspaces/sessions/(frontend)/_lib/terminalApi.native');
  const lines = Array.from({ length: 48 }, () => '\u001b[32m你好😀'.repeat(300));
  const load = vi.fn().mockResolvedValue({ lines, capabilities: { readable: true }, ended: true });
  const read = finiteScreenReader(load);
  const signal = new AbortController().signal;
  let offset = 0;
  let generation: string | undefined;
  const chunks: Buffer[] = [];
  let hasMore = true;
  while (hasMore) {
    const result = await read(offset, generation, signal);
    const bytes = Buffer.from(result.chunk, 'base64');
    expect(bytes.length).toBeLessThanOrEqual(65536);
    expect(result.reset).toBe(chunks.length === 0);
    expect(result.offset).toBe(offset + bytes.length);
    offset = result.offset;
    generation = result.generation;
    chunks.push(bytes);
    hasMore = result.hasMore;
  }
  expect(load).toHaveBeenCalledTimes(1);
  expect(Buffer.concat(chunks).toString('utf8')).toBe(lines.join('\r\n'));
  const cancelled = new AbortController();
  cancelled.abort();
  await expect(read(offset, generation, cancelled.signal)).rejects.toThrow('cancelled');
  expect(load).toHaveBeenCalledTimes(1);
});

it('fetches genuine media bytes through the scoped sealed artifact route and validates bounds', async () => {
  const { fetchArtifactMedia } =
    await import('../src/extensions/workspaces/sessions/(frontend)/_lib/terminalApi.native');
  const signal = new AbortController().signal;
  transport.mockResolvedValueOnce(
    new Response(new Uint8Array([0, 255, 1]), { headers: { 'content-type': 'application/pdf' } }),
  );
  expect(await fetchArtifactMedia(WORKSPACE, RUN_KEY, 'nested/a.pdf', OWNER_SESSION, signal)).toEqual({
    data: 'AP8B',
    mimeType: 'application/pdf',
  });
  expect(transport).toHaveBeenLastCalledWith(
    '/api/workspaces/owner/sessions/parent/plugins/workflow/runs/repo/run/artifacts/nested/a.pdf?raw=1',
    { signal },
  );
  transport.mockResolvedValueOnce(new Response('', { headers: { 'content-type': 'text/html' } }));
  await expect(fetchArtifactMedia(WORKSPACE, RUN_KEY, 'a', null, signal)).rejects.toThrow('type');
  transport.mockResolvedValueOnce(
    new Response('', { headers: { 'content-type': 'image/png', 'content-length': String(5 * 1024 * 1024 + 1) } }),
  );
  await expect(fetchArtifactMedia(WORKSPACE, RUN_KEY, 'a', null, signal)).rejects.toThrow('limit');
});

it('does not publish cancelled screen or binary responses', async () => {
  const { finiteScreenReader, fetchArtifactMedia } =
    await import('../src/extensions/workspaces/sessions/(frontend)/_lib/terminalApi.native');
  const controller = new AbortController();
  const load = vi.fn(async () => {
    controller.abort();
    return { lines: ['cancelled'], capabilities: { readable: true, writable: false, resizable: false } };
  });
  await expect(finiteScreenReader(load)(0, undefined, controller.signal)).rejects.toThrow('cancelled');
  const mediaController = new AbortController();
  transport.mockImplementationOnce(async () => {
    mediaController.abort();
    return new Response('bytes', { headers: { 'content-type': 'image/png' } });
  });
  await expect(fetchArtifactMedia(WORKSPACE, RUN_KEY, 'a.png', null, mediaController.signal)).rejects.toThrow(
    'cancelled',
  );
});

it('binds serial artifact ranges to one version and rejects changed or incomplete content', async () => {
  const { prepareArtifactSave } =
    await import('../src/extensions/workspaces/sessions/(frontend)/_lib/terminalApi.native');
  const signal = new AbortController().signal;
  transport.mockResolvedValueOnce(
    new Response(new Uint8Array(1), {
      status: 206,
      headers: { 'content-range': 'bytes 0-0/6291457', etag: '"v1"', 'content-type': 'application/zip' },
    }),
  );
  const save = await prepareArtifactSave(WORKSPACE, RUN_KEY, 'nested/bundle.zip', OWNER_SESSION, signal);
  expect(save.size).toBe(6291457);
  expect(save.name).toBe('bundle.zip');
  transport.mockResolvedValueOnce(
    new Response(new Uint8Array(2), { status: 206, headers: { 'content-range': 'bytes 0-1/6291457', etag: '"v1"' } }),
  );
  expect(await save.read(0, 2, signal)).toHaveLength(2);
  expect(transport.mock.calls.at(-1)?.[1].headers['If-Match']).toBe('"v1"');
  transport.mockResolvedValueOnce(new Response(null, { status: 412 }));
  await expect(save.read(2, 2, signal)).rejects.toThrow('changed');
  transport.mockResolvedValueOnce(
    new Response(new Uint8Array(1), { status: 206, headers: { 'content-range': 'bytes 2-3/6291457', etag: '"v1"' } }),
  );
  await expect(save.read(2, 2, signal)).rejects.toThrow('incomplete');
  const controller = new AbortController();
  controller.abort();
  await expect(save.read(0, 1, controller.signal)).rejects.toThrow('cancelled');
});

// Node tests supply bytes through the same host capability as native compositions.
bindNativeByteCodec({
  encode: (bytes, urlSafe) => Buffer.from(bytes).toString(urlSafe ? 'base64url' : 'base64'),
  decode: (text) => new Uint8Array(Buffer.from(text, 'base64')),
});
