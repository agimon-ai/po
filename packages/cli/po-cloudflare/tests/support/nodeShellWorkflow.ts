import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

import type { PoHeadlessHostService } from '@agimon-ai/po-core/headless';
import type { PoServerHostService } from '@agimon-ai/po-core/serverPlugin';
import {
  PO_WORKFLOW_ADMISSIONS_SERVICE,
  PO_WORKFLOW_DEFINITION_SOURCES_SERVICE,
  PO_WORKFLOW_RUNS_SERVICE,
  type PoWorkflowRunsService,
} from '@agimon-ai/po-core/workflow';
import { vi, expect } from 'vitest';

import { createWorkflowServerRuntime } from '../../../../../layers/automation/po-workflow/src/services/serverRuntime';
import type { MountedWorkflowAdmissions } from '../../../../../layers/automation/po-workflow/src/services/workflowDestination';
import { createWorkflowServices } from '../../../../../layers/automation/po-workflow/src/services/workflowServices';
import { fakeScope } from '../../../../../layers/automation/po-workflow/tests/helpers/fakeScope';
import {
  createTestWorkflowRuntime,
  createTestWorkflowStore,
  closeTestWorkflowStore,
} from '../../../../../layers/automation/po-workflow/tests/helpers/workflowRuntime';

export async function nodeShellWorkflow(cwd: string, workspaceId: string, sessionId: string) {
  const environment = { PATH: '/usr/bin:/bin', HOME: cwd };
  const store = createTestWorkflowStore(join(cwd, 'workflow.sqlite'));
  const runtime = createTestWorkflowRuntime({
    cwd,
    homeDirectory: cwd,
    temporaryDirectory: cwd,
    baseEnvironment: environment,
    workflowStore: store,
  });
  const services = createWorkflowServices();
  services.register({ source: 'repo', directory: cwd });
  const scope = fakeScope({ [PO_WORKFLOW_DEFINITION_SOURCES_SERVICE]: services });
  const host = {
    context: {
      cwd,
      repoRoot: cwd,
      sessionId,
      environment,
      selection: { state: {} },
      client: { notify: vi.fn() },
      session: { appendMessage: vi.fn(), appendCustomEntry: vi.fn(), admitMessage: vi.fn() },
    },
    assertActive: vi.fn(),
    registerToolRestriction: () => ({ dispose() {} }),
  } as unknown as PoHeadlessHostService;
  const server = {
    context: {
      cwd,
      workspaceId,
      environment,
      homeDirectory: cwd,
      directEvents: { publish: vi.fn(), subscribe: () => () => {} },
    },
  } as unknown as PoServerHostService;
  const plugin = createWorkflowServerRuntime(host, server, runtime);
  const detach = await plugin.attach(scope);
  await plugin.onStart();
  await vi.waitFor(() => expect(services.owner(sessionId)).toBeDefined());
  const admissions = scope.provided(PO_WORKFLOW_ADMISSIONS_SERVICE) as MountedWorkflowAdmissions;
  const runs = scope.provided(PO_WORKFLOW_RUNS_SERVICE) as PoWorkflowRunsService;
  return {
    admissions,
    runs,
    async probe(key: string, script: string) {
      const definition = { source: 'repo', key };
      writeFileSync(
        join(cwd, key),
        'name: Placement\njobs:\n  check:\n    steps:\n      - run: ' + JSON.stringify(script) + '\n',
      );
      const { requirements } = await admissions.requirements!(definition);
      return { kind: 'workflow', workspaceId, definition, revision: requirements.revision } as const;
    },
    async close() {
      await plugin.onDispose();
      await detach();
      await closeTestWorkflowStore(store);
    },
  };
}
