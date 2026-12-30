import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import type { PoHubChannelHost } from '@agimon-ai/po-core/hubChannel';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { readRunArtifacts, workflowArtifactVisible, workflowRunLocations } from '../src/services/workflowArtifacts';
import { createWorkflowApi } from '../src/services/workflowHubApi';
import { WorkflowRegistryService } from '../src/services/WorkflowRegistryService';
import { createWorkflowsChannel } from '../src/services/workflowsHubChannel';
import { readWorkflowRuns } from '../src/services/workflowWatcher';
import { createTestWorkflowRuntime } from './helpers/workflowRuntime';

const directories: string[] = [];
afterEach(() => {
  for (const directory of directories.splice(0)) fs.rmSync(directory, { recursive: true, force: true });
});

function fixture() {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-workflow-artifacts-'));
  directories.push(home);
  const agent = path.join(home, 'agent');
  const environment = { HOME: home, PI_CODING_AGENT_DIR: agent };
  const runtime = createTestWorkflowRuntime({
    cwd: home,
    homeDirectory: home,
    temporaryDirectory: home,
    baseEnvironment: environment,
  });
  const root = (owner: string) => path.join(agent, 'po-artifacts', owner, 'workflow');
  const api = (sessionId?: string) =>
    createWorkflowApi(runtime).start({
      scope: sessionId === undefined ? 'host' : 'session',
      homeDirectory: home,
      environment,
      ...(sessionId === undefined ? {} : { sessionId }),
      onNotice: () => undefined,
    });
  const add = async (registryHome: string, owner: string, text: string, launcher = 'parent') => {
    const registry = new WorkflowRegistryService(runtime, registryHome);
    const run = await registry.createRun({
      displayName: 'same-key',
      workspace: 'repo',
      workflowPath: path.join(home, 'example.workflow.yml'),
      dryRun: false,
      env: { PO_SESSION_ID: owner, PO_WORKFLOW_LAUNCHER_SESSION_ID: launcher, PRIVATE_TOKEN: 'never-download' },
      inputs: {},
      prompt: '',
    });
    fs.writeFileSync(path.join(run.runDir, 'output.md'), text);
    return { registry, run };
  };
  return { home, agent, environment, runtime, root, api, add };
}

describe('workflow artifact storage', () => {
  it('bounds output probes and ignores unrelated declarations when opening a folder', async () => {
    const f = fixture();
    const { run, registry } = await f.add(f.root('owner'), 'owner', 'output');
    const record = await registry.readRunRecordById(run.runId);
    const folder = path.join(run.runDir, 'folder');
    fs.mkdirSync(folder);
    const entries = Array.from({ length: 40 }, (_, index) => {
      const name = 'file-' + String(index);
      fs.writeFileSync(path.join(folder, name), 'test');
      return { path: 'folder/' + name, kind: 'file' as const, description: name };
    });
    fs.writeFileSync(path.join(folder, 'extra'), 'extra');
    let active = 0;
    let peak = 0;
    const canonicalPath = f.runtime.fs.canonicalPath.bind(f.runtime.fs);
    const calls = vi.spyOn(f.runtime.fs, 'canonicalPath').mockImplementation(async (...args) => {
      peak = Math.max(peak, ++active);
      try {
        return await canonicalPath(...args);
      } finally {
        active--;
      }
    });
    try {
      const outputs = await readRunArtifacts(
        f.runtime,
        run.runDir,
        {
          ...record,
          runDirectory: {
            description: 'Outputs',
            entries: [...entries, { path: 'output.md', kind: 'file', description: 'Other' }],
          },
        },
        'folder',
      );
      expect(outputs.map((entry) => entry.path)).toEqual([...entries.map((entry) => entry.path), 'folder/extra']);
      expect(calls).toHaveBeenCalledTimes(1 + outputs.length);
      expect(peak).toBeLessThanOrEqual(16);
      expect(active).toBe(0);
    } finally {
      calls.mockRestore();
    }
  });

  it('discovers registry homes from the store, never from folders on disk', async () => {
    const f = fixture();
    await f.add(f.root('valid-owner'), 'valid-owner', 'output');
    fs.mkdirSync(f.root('folder-only'), { recursive: true });
    const locations = await workflowRunLocations(f.runtime, [f.root('own')]);
    expect(locations).toEqual([
      { homeDir: f.root('own'), ownerSessionId: 'own' },
      { homeDir: f.root('valid-owner'), ownerSessionId: 'valid-owner' },
    ]);
  });

  it('refuses discovery without the Po database', async () => {
    const f = fixture();
    await expect(workflowRunLocations({ ...f.runtime, workflowStore: undefined })).rejects.toThrow(
      'Workflow run state requires the Po database (po/db), which this host has not bound.',
    );
  });

  it('discovers a run under a custom agent root in APIs and channel history', async () => {
    const f = fixture();
    const registryHome = path.join(f.home, 'custom-agent', 'po-artifacts', 'custom-owner', 'workflow');
    await f.add(registryHome, 'custom-owner', 'custom output');
    expect(await workflowRunLocations(f.runtime)).toContainEqual({
      homeDir: registryHome,
      ownerSessionId: 'custom-owner',
    });
    const api = f.api('parent');
    const response = await api.fetch(new Request('http://po/runs/repo/custom-owner~same-key/artifacts/output.md'));
    expect(response.status).toBe(200);
    expect(((await response.json()) as { text: string }).text).toBe('custom output');
    const scope = { sessionId: 'parent', cwd: f.home, environment: f.environment };
    const source = createWorkflowsChannel({ runtime: f.runtime }).start({
      sessions: () => [scope],
      directEvents: { subscribe: () => () => undefined },
      publish: () => undefined,
      onNotice: (message: string) => {
        throw new Error(message);
      },
    } as unknown as PoHubChannelHost);
    source.sessionAdded!(scope);
    await expect.poll(() => source.payloadFor(scope)).toMatchObject({ runs: [{ routeKey: 'custom-owner~same-key' }] });
    source.close();
    api.close();
  });

  it('keeps same run keys from different owners apart', async () => {
    const f = fixture();
    await f.add(f.root('owner-a'), 'owner-a', 'first');
    await f.add(f.root('owner-b'), 'owner-b', 'second');
    const runs = await readWorkflowRuns(f.runtime);
    expect(runs.map((run) => run.view.routeKey ?? '').sort((left, right) => left.localeCompare(right))).toEqual([
      'owner-a~same-key',
      'owner-b~same-key',
    ]);
    expect(runs.every((run) => run.view.runKey === 'same-key')).toBe(true);
  });

  it('routes owner-qualified reads and writes to the original registry and denies sibling sessions', async () => {
    const f = fixture();
    const a = await f.add(f.root('owner-a'), 'owner-a', 'first');
    const b = await f.add(f.root('owner-b'), 'owner-b', 'second');
    const parent = f.api('parent');
    const url = 'http://po/runs/repo/owner-a~same-key';
    const read = await parent.fetch(new Request(`${url}/artifacts/output.md`));
    expect(read.status).toBe(200);
    expect(((await read.json()) as { text: string }).text).toBe('first');
    expect((await f.api('unrelated').fetch(new Request(`${url}/artifacts/output.md`))).status).toBe(404);
    const deniedStop = await parent.fetch(
      new Request(`${url}/stop`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'stop', expectedRunId: a.run.runId }),
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(deniedStop.status).toBe(403);
    const ownerApi = f.api('owner-a');
    const stop = await ownerApi.fetch(
      new Request(`${url}/stop`, {
        method: 'POST',
        body: JSON.stringify({ reason: 'stop', expectedRunId: a.run.runId }),
        headers: { 'content-type': 'application/json' },
      }),
    );
    expect(stop.status).toBe(200);
    const stopRequest = async (registry: WorkflowRegistryService) =>
      (await registry.inspectRunState('repo', 'same-key'))[0]?.files['stop-request.json'];
    expect(await stopRequest(a.registry)).toBeDefined();
    expect(await stopRequest(b.registry)).toBeUndefined();
    const keys = await ownerApi.fetch(
      new Request(`${url}/keys`, {
        method: 'POST',
        body: JSON.stringify({ token: 'x', data: 'hello' }),
        headers: { 'content-type': 'application/json' },
      }),
    );
    // The body survived dispatch: a non-terminal run refuses control, not malformed JSON.
    expect(keys.status).toBe(409);
    ownerApi.close();
    expect((await parent.fetch(new Request('http://po/runs/repo/bad%zz/artifacts'))).status).toBe(400);
    expect((await parent.fetch(new Request('http://po/runs/repo/unknown~same-key/artifacts'))).status).toBe(404);
    const global = f.api();
    expect((await global.fetch(new Request('http://po/runs/repo/owner-b~same-key/artifacts/output.md'))).status).toBe(
      200,
    );
    parent.close();
    global.close();
  });

  it("resolves a session's unqualified keys and hides private records from listings and direct reads", async () => {
    const f = fixture();
    const { run } = await f.add(f.root('owner-a'), 'owner-a', 'own');
    fs.writeFileSync(path.join(run.runDir, 'recovery-claim.json'), '{"claimId":"private"}');
    const api = f.api('owner-a');
    const base = 'http://po/runs/repo/same-key/artifacts';
    expect((await api.fetch(new Request(`${base}/output.md`))).status).toBe(200);
    const listing = (await (await api.fetch(new Request(base))).json()) as { artifacts: { path: string }[] };
    expect(listing.artifacts.map((item) => item.path)).not.toContain('run.json');
    expect(listing.artifacts.map((item) => item.path)).not.toContain('recovery-claim.json');
    for (const name of ['run.json', 'recovery-claim.json']) {
      expect((await api.fetch(new Request(`${base}/${name}`))).status).toBe(403);
      expect((await api.fetch(new Request(`${base}/${name}?raw=1`))).status).toBe(403);
    }
    api.close();
  });

  it('uses the same visibility policy for artifact tree traversal and direct output', () => {
    expect(workflowArtifactVisible('workflow', 'directory')).toBe(true);
    expect(workflowArtifactVisible('workflow/workspaces/repo/completed/key', 'directory')).toBe(true);
    expect(workflowArtifactVisible('workflow/workspaces/repo/completed/key/report/result.md', 'file')).toBe(true);
    for (const name of ['run.json', 'repair.json', 'recovery-claim.json', 'run.json.42.tmp']) {
      expect(workflowArtifactVisible(`workflow/workspaces/repo/error/key/${name}`, 'file')).toBe(false);
      expect(workflowArtifactVisible(`workflows/repo/key/${name}`, 'file')).toBe(false);
    }
    expect(workflowArtifactVisible('workflow/workspaces/repo/error/key.recovery-claim.lock', 'directory')).toBe(false);
    expect(workflowArtifactVisible('workflow/foreign/report.md', 'file')).toBe(false);
    expect(workflowArtifactVisible('foreign/report.md', 'file')).toBe(false);
    // Run folders: output shows, engine state stays private.
    expect(workflowArtifactVisible('workflows/repo/key', 'directory')).toBe(true);
    expect(workflowArtifactVisible('workflows/repo/key/report/result.md', 'file')).toBe(true);
    expect(workflowArtifactVisible('workflows/repo/key/.workflow/versions/1.json', 'file')).toBe(false);
    expect(workflowArtifactVisible('workflows/repo/key/issues/a/repair.json', 'file')).toBe(false);
    expect(workflowArtifactVisible('workflows/repo/key.recovery-claim.lock', 'directory')).toBe(false);
    expect(workflowArtifactVisible('workflows/repo/stray.md', 'file')).toBe(false);
  });
});
