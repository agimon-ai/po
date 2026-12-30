import { mountPackageApi } from '@agimon-ai/po-core/testing';
import { describe, expect, it } from 'vitest';

import { createWorkflowApi } from '../../src/services/workflowHubApi';
import { createTestWorkflowRuntime, createTestWorkflowStore } from '../helpers/workflowRuntime';
const api = createWorkflowApi(
  createTestWorkflowRuntime({
    cwd: '/missing-workflow-contract-home',
    homeDirectory: '/missing-workflow-contract-home',
    temporaryDirectory: '/missing-workflow-contract-home',
    baseEnvironment: {},
    workflowStore: createTestWorkflowStore(),
  }),
);
const hostedApi = {
  ...api,
  start: (context: Parameters<typeof api.start>[0]) =>
    api.start({ ...context, homeDirectory: '/missing-workflow-contract-home' }),
};
describe('the API surface', () => {
  it('answers on the path a browser asks for, once the host strips the mount', async () => {
    const mounted = mountPackageApi(hostedApi, { scope: 'host' });

    // A run that does not exist is the cheapest route that proves the mount:
    // the 404 is the package's own, not the harness refusing to route.
    const response = await mounted.fetch('/api/plugins/workflow/runs/repo/absent-run/artifacts');

    expect(mounted.mountPath).toBe('/api/plugins/workflow');
    expect(response.status).toBe(404);
    expect(await response.json()).toMatchObject({ error: expect.stringContaining('absent-run') });
    mounted.close();
  });

  it('refuses a path outside its own mount', async () => {
    const mounted = mountPackageApi(hostedApi, { scope: 'host' });

    expect((await mounted.fetch('/api/plugins/runner/runs')).status).toBe(404);
    mounted.close();
  });
});
