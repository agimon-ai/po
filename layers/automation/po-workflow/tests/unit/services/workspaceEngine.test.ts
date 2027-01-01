import { describe, expect, it } from 'vitest';

import { createDefinitionEngine } from '../../../src/services/workspaceEngine';
import type { DefinitionCall, DiscoveryCall } from '../../../src/services/workspaceEngine/type';
const path = 'same.workflow.yaml';
function call(content: string, signal = new AbortController().signal): DefinitionCall & DiscoveryCall {
  return {
    cwd: '/repo',
    signal,
    exists: async () => true,
    isStored: () => false,
    onGithubSha: async () => {},
    readText: async () => content,
    listDir: async () => [{ name: path, kind: 'file' }],
  };
}
const options = { page: 1, pageSize: 10 };
describe('workspace workflow definitions', () => {
  it('reports a failed optional library without hiding local workflows', async () => {
    const engine = createDefinitionEngine();
    const local = call('name: local');
    const warnings: string[] = [];
    const input = {
      ...local,
      async listDir(directory: string) {
        if (directory === '/private') throw new Error('denied');
        return local.listDir(directory);
      },
    };
    const query = { ...options, library: [{ source: 'org', directory: '/private' }] };
    const result = await engine.listWorkflows(
      {
        ...input,
        async warnLibraryFailure(source, reason) {
          warnings.push(source + ':' + reason);
        },
      },
      '.',
      query,
    );
    expect(warnings).toEqual(['org:Error']);
    expect(result.workflows.map((item) => item.name)).toEqual(['local']);
    await expect(engine.listWorkflows(input, '.', query)).rejects.toThrow('denied');
  });
  it('isolates summary fields and rechecks file access and contents on every listing', async () => {
    const engine = createDefinitionEngine();
    const text = 'name: demo\ntags: [Build]';
    const first = await engine.listWorkflows(call(text), '.', options);
    first.workflows[0]!.tags.push('local');
    const next = await engine.listWorkflows(call(text), '.', options);
    expect(next.workflows[0]!.tags).toEqual(['build']);
    const denied = {
      ...call(text),
      readText: async () => {
        throw new Error('revoked');
      },
    };
    await expect(engine.listWorkflows(denied, '.', options)).rejects.toThrow('revoked');
    const edited = await engine.listWorkflows(call('name: edited'), '.', options);
    expect(edited.workflows[0]!.name).toBe('edited');
  });
  it('isolates nested tool schema descriptors across session registrations', () => {
    const engine = createDefinitionEngine();
    for (const key of ['list', 'launch', 'run', 'tools', 'delete', 'requirements'] as const) {
      const descriptor = engine.toolSchema(key);
      expect(descriptor).toMatchObject({ type: 'object', additionalProperties: false });
      const original = structuredClone(descriptor);
      Object.assign(descriptor['properties'] as object, { unrelated: {} });
      expect(engine.toolSchema(key)).toEqual(original);
    }
  });
  it('reads the same path with each caller’s permissions and checkout', async () => {
    const engine = createDefinitionEngine();
    const allowed = call('name: first\njobs: { build: { steps: [{run: echo}] } }');
    const denied = {
      ...allowed,
      readText: async () => {
        throw new Error('denied');
      },
    };
    await Promise.all([
      expect(engine.reader(allowed).parseWorkflowFile(path)).resolves.toMatchObject({ name: 'first' }),
      expect(engine.reader(denied).parseWorkflowFile(path)).rejects.toThrow('denied'),
      expect(engine.listWorkflows(denied, '.', options)).rejects.toThrow('denied'),
      expect(engine.listWorkflows(call('name: second'), '.', options)).resolves.toMatchObject({
        workflows: [{ name: 'second' }],
      }),
    ]);
    await expect(engine.reader(call('worktree: stale')).parseWorkflowFile(path)).rejects.toMatchObject({
      code: 'WORKFLOW_REMOVED_KEY',
    });
  });
  it('cancels in-flight discovery and parsing without retiring another caller', async () => {
    const engine = createDefinitionEngine();
    const controller = new AbortController();
    const retired = call('name: old', controller.signal);
    const listing = engine.listWorkflows(retired, '.', options);
    const parse = engine.reader(retired).parseWorkflowTemplateFile(path);
    const current = call('name: current');
    const live = engine.listWorkflows(current, '.', options);
    controller.abort(new Error('retired'));
    await expect(listing).rejects.toThrow('retired');
    await expect(parse).rejects.toThrow('retired');
    await expect(live).resolves.toMatchObject({ workflows: [{ name: 'current' }] });
    await expect(engine.reader(current).parseWorkflowTemplateFile(path)).resolves.toMatchObject({ name: 'current' });
  });
});
