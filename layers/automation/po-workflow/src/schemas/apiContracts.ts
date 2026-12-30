import { defineApiContract, jsonApiResponses, type PoHttpContract } from '@agimon-ai/po-core/apiContracts';
import { Type } from 'typebox';

import { DynamicWorkflowSnapshotSchema } from './dynamicWorkflowSnapshot';

const API_BASE_PATH = 'workflow';
const OWNER_AUTHENTICATION = 'owner';
const S = Type.String();
const N = Type.Number();
const B = Type.Boolean();
const O = Type.Optional;
const values = <T extends string>(items: T[]) => Type.Union(items.map((item) => Type.Literal(item)));
const Progress = values(['running', 'completed', 'skipped', 'failed', 'pause_requested', 'paused', 'resumed']);
const Step = { name: S, status: Progress, reason: O(S), group: O(S), startedAt: O(S), endedAt: O(S) };
const Usage = Type.Object({
  tokens: O(Type.Object({ input: N, output: N, cacheRead: N, cacheWrite: N, total: N })),
  costUsd: O(N),
  toolCount: O(N),
});
const Children = Type.Array(
  Type.Object({
    lead: S,
    continuations: N,
    maxContinuations: N,
    criteria: Type.Array(
      Type.Object({
        key: S,
        description: S,
        verifiedBy: S,
        status: values(['unchecked', 'checked', 'not-met']),
        feedback: O(S),
        invocationId: O(S),
      }),
    ),
    invocations: Type.Array(
      Type.Object({
        invocationId: S,
        job: S,
        state: values(['running', 'completed', 'failed', 'interrupted']),
        sessionIds: Type.Array(S),
        startedAt: S,
        endedAt: O(S),
        error: O(S),
        usage: O(Usage),
      }),
    ),
  }),
);
const Run = Type.Object({
  runKey: S,
  routeKey: O(S),
  runId: O(S),
  ownerSessionId: O(S),
  launcherSessionId: O(S),
  workspace: S,
  displayName: S,
  workflowName: O(S),
  workflowPath: S,
  stage: values(['running', 'completed', 'error']),
  outcome: O(values(['success', 'skipped', 'failed', 'interrupted'])),
  executionState: O(values(['running', 'pause_requested', 'paused', 'resume_requested'])),
  prompt: O(S),
  startedAt: S,
  finishedAt: O(S),
  errorMessage: O(S),
  failedJob: O(S),
  waiting: O(Type.Literal(true)),
  stale: O(B),
  staleReason: O(S),
  worktreeBranch: O(S),
  position: O(Type.Object({ job: S, step: O(S), index: O(N), total: O(N) })),
  children: O(Children),
  childUsage: O(
    Type.Object({
      complete: B,
      invocationCount: N,
      tokensKnown: N,
      costKnown: N,
      toolCountKnown: N,
      tokens: O(Type.Object({ input: N, output: N, cacheRead: N, cacheWrite: N, total: N })),
      costUsd: O(N),
      toolCount: O(N),
    }),
  ),
  childStatusErrors: O(Type.Array(Type.Object({ lead: O(S), message: S }))),
  jobs: Type.Array(
    Type.Object({
      ...Step,
      phase: values(['pre', 'job', 'post']),
      index: O(N),
      total: O(N),
      steps: Type.Array(Type.Object(Step)),
    }),
  ),
});
export const WorkflowRunsSchema = Type.Object({ runs: Type.Array(Run) });
const Artifact = { path: S, kind: values(['file', 'directory']), description: S, producedBy: Type.Array(S) };
export const WorkflowCatalogSchema = Type.Object({
  cwd: S,
  warning: O(S),
  workflows: Type.Array(
    Type.Object({
      path: S,
      relativePath: S,
      name: S,
      description: S,
      tags: Type.Array(S),
      triggers: Type.Array(S),
      inputs: Type.Array(
        Type.Object({
          name: S,
          description: O(S),
          required: O(B),
          default: O(S),
          type: O(S),
          options: O(Type.Array(S)),
        }),
      ),
      jobs: Type.Array(Type.Object({ name: S, steps: Type.Array(S) })),
      artifacts: Type.Array(Type.Object(Artifact)),
      runners: O(Type.Array(S)),
      commands: O(Type.Array(S)),
      choices: O(Type.Array(S)),
      error: O(S),
    }),
  ),
});
const Screen = Type.Object({
  lines: Type.Array(S),
  capabilities: Type.Object({ readable: B, writable: B, resizable: B, reason: O(S) }),
  ended: O(B),
});
const Control = Type.Object({ held: B, token: O(S), reason: O(S) });
const root = '/runs/{workspace}/{runKey}';
export const apiContracts = defineApiContract({
  version: 1,
  dynamic: [],
  http: (['host', 'workspace', 'session'] as const).flatMap((scope): PoHttpContract[] => [
    {
      id: 'workflow.catalog.refresh',
      scope,
      basePath: API_BASE_PATH,
      path: '/catalog',
      method: 'GET',
      authentication: OWNER_AUTHENTICATION,
      description: 'Refresh launchable definitions from the mounting runtime filesystem.',
      responses: jsonApiResponses(WorkflowCatalogSchema),
    },
    {
      id: 'workflow.screen',
      scope,
      basePath: API_BASE_PATH,
      path: `${root}/screen/stream`,
      method: 'GET',
      authentication: OWNER_AUTHENTICATION,
      description: 'Follow the workflow terminal.',
      responses: {
        '200': {
          description: 'SSE stream with JSON screen events.',
          contentType: 'text/event-stream',
          schema: S,
          events: { screen: Screen },
        },
        '404': { description: 'Run unavailable.', schema: Type.Object({ error: S }) },
      },
    },
    {
      id: 'workflow.control',
      scope,
      basePath: API_BASE_PATH,
      path: `${root}/control`,
      method: 'POST',
      authentication: OWNER_AUTHENTICATION,
      description: 'Take or release the keyboard.',
      body: { required: true, contentType: 'application/json', schema: Type.Object({ release: O(B), token: O(S) }) },
      responses: { ...jsonApiResponses(Control), '409': { description: 'Keyboard unavailable.', schema: Control } },
    },
    {
      id: 'workflow.keys',
      scope,
      basePath: API_BASE_PATH,
      path: `${root}/keys`,
      method: 'POST',
      authentication: OWNER_AUTHENTICATION,
      description: 'Write terminal data with the control token.',
      body: { required: true, contentType: 'application/json', schema: Type.Object({ token: S, data: S }) },
      responses: {
        '204': { description: 'Data written.' },
        '400': { description: 'Invalid request.', schema: Type.Object({ error: S }) },
        '409': { description: 'Write refused.', schema: Type.Object({ error: S }) },
      },
    },
    {
      id: 'workflow.resize',
      scope,
      basePath: API_BASE_PATH,
      path: `${root}/resize`,
      method: 'POST',
      authentication: OWNER_AUTHENTICATION,
      description: 'Resize the terminal.',
      body: { required: true, contentType: 'application/json', schema: Type.Object({ token: S, columns: N, rows: N }) },
      responses: jsonApiResponses(Type.Object({ resized: B })),
    },
    {
      id: 'workflow.stop',
      scope,
      basePath: API_BASE_PATH,
      path: `${root}/stop`,
      method: 'POST',
      authentication: OWNER_AUTHENTICATION,
      description: 'Request a running or waiting workflow run owned by this session to stop.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({ expectedRunId: S }),
      },
      responses: {
        ...jsonApiResponses(
          Type.Object({
            requested: Type.Literal(true),
            approvalWithdrawal: O(values(['confirmed', 'unconfirmed'])),
          }),
        ),
        '400': { description: 'Missing expectedRunId.', schema: Type.Object({ error: S }) },
        '403': { description: 'Not owned by this session.', schema: Type.Object({ error: S }) },
        '409': { description: 'Run cannot be stopped.', schema: Type.Object({ error: S }) },
      },
    },
    {
      id: 'workflow.pause',
      scope,
      basePath: API_BASE_PATH,
      path: `${root}/pause`,
      method: 'POST',
      authentication: OWNER_AUTHENTICATION,
      description: 'Request a running workflow owned by this session to pause at its next safe point.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({ reason: O(S), expectedRunId: S }),
      },
      responses: {
        ...jsonApiResponses(Type.Object({ requested: Type.Literal(true) })),
        '400': { description: 'Missing expectedRunId.', schema: Type.Object({ error: S }) },
        '403': { description: 'Not owned by this session.', schema: Type.Object({ error: S }) },
        '409': { description: 'Run cannot be paused.', schema: Type.Object({ error: S }) },
      },
    },
    {
      id: 'workflow.resume',
      scope,
      basePath: API_BASE_PATH,
      path: `${root}/resume`,
      method: 'POST',
      authentication: OWNER_AUTHENTICATION,
      description: 'Request a paused workflow owned by this session to resume.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({ expectedRunId: S }),
      },
      responses: {
        ...jsonApiResponses(Type.Object({ requested: Type.Literal(true) })),
        '400': { description: 'Missing expectedRunId.', schema: Type.Object({ error: S }) },
        '403': { description: 'Not owned by this session.', schema: Type.Object({ error: S }) },
        '409': { description: 'Run cannot be resumed.', schema: Type.Object({ error: S }) },
      },
    },
    {
      id: 'workflow.steer',
      scope,
      basePath: API_BASE_PATH,
      path: `${root}/steer`,
      method: 'POST',
      authentication: OWNER_AUTHENTICATION,
      description: 'Send guidance to the agent session of a running step.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({ message: S, expectedRunId: S, step: O(S) }),
      },
      responses: {
        ...jsonApiResponses(Type.Object({ delivered: Type.Literal(true) })),
        '400': { description: 'Missing guidance message or expectedRunId.', schema: Type.Object({ error: S }) },
        '403': { description: 'Not owned by this session.', schema: Type.Object({ error: S }) },
        '409': { description: 'Step cannot be steered.', schema: Type.Object({ error: S }) },
      },
    },
    {
      id: 'workflow.delete',
      scope,
      basePath: API_BASE_PATH,
      path: root,
      method: 'DELETE',
      authentication: OWNER_AUTHENTICATION,
      description: 'Delete a settled run, tombstone its registry records, and remove its directory.',
      body: {
        required: true,
        contentType: 'application/json',
        schema: Type.Object({ expectedRunId: S }),
      },
      responses: {
        ...jsonApiResponses(
          Type.Object({
            deleted: Type.Literal(true),
            approvalWithdrawal: O(values(['confirmed', 'unconfirmed'])),
          }),
        ),
        '400': { description: 'Missing expectedRunId.', schema: Type.Object({ error: S }) },
        '403': { description: 'Not authorized to delete this run.', schema: Type.Object({ error: S }) },
        '409': { description: 'Run cannot be deleted.', schema: Type.Object({ error: S }) },
      },
    },
    {
      id: 'workflow.openRunDirectory',
      scope,
      basePath: API_BASE_PATH,
      path: `${root}/open-directory`,
      method: 'POST',
      authentication: OWNER_AUTHENTICATION,
      description: 'Open the registered run folder in Finder. Local callers only.',
      responses: {
        ...jsonApiResponses(Type.Object({ opened: Type.Literal(true) })),
        '403': { description: 'Local caller required.', schema: Type.Object({ error: S }) },
        '409': { description: 'Folder opening unavailable.', schema: Type.Object({ error: S }) },
      },
    },
    {
      id: 'workflow.artifacts',
      scope,
      basePath: API_BASE_PATH,
      path: `${root}/artifacts`,
      method: 'GET',
      authentication: OWNER_AUTHENTICATION,
      description: 'List declared and discovered artifacts, or immediate children of a directory.',
      parameters: [{ name: 'directory', in: 'query', required: false, schema: S }],
      responses: jsonApiResponses(
        Type.Object({
          runDir: S,
          description: S,
          artifacts: Type.Array(
            Type.Object({
              ...Artifact,
              declared: B,
              state: values(['written', 'empty', 'pending', 'unreadable']),
              size: O(N),
              modifiedAt: O(S),
            }),
          ),
        }),
      ),
    },
    {
      id: 'workflow.artifact',
      scope,
      basePath: API_BASE_PATH,
      path: `${root}/artifacts/{name}`,
      method: 'GET',
      authentication: OWNER_AUTHENTICATION,
      description:
        'Read artifact metadata and text. name may contain nested path segments. raw=1 streams binary with its media type and supports byte ranges.',
      parameters: [
        { name: 'raw', in: 'query', required: false, schema: values(['0', '1']) },
        { name: 'download', in: 'query', required: false, schema: values(['0', '1']) },
        { name: 'range', in: 'header', required: false, schema: S },
      ],
      responses: {
        ...jsonApiResponses(
          Type.Union([Type.Object({ path: S, size: N, modifiedAt: S, mimeType: O(S), text: O(S), truncated: B }), S]),
        ),
        '206': { description: 'Partial raw bytes.', contentType: 'application/octet-stream', schema: S },
        '416': { description: 'Unsatisfiable byte range.' },
      },
    },
  ]),
  sockets: (['host', 'workspace'] as const).flatMap((scope) => [
    {
      id: 'workflow.runs',
      scope,
      service: 'po.hub',
      member: 'workflow_runs',
      kind: 'channel',
      direction: 'server-to-client',
      description: 'Workflow runs channel payload.',
      input: WorkflowRunsSchema,
    },
    {
      id: 'workflow.catalog',
      scope,
      service: 'po.hub',
      member: 'workflow_catalog',
      kind: 'channel',
      direction: 'server-to-client',
      description: 'Workflow catalog channel payload.',
      input: WorkflowCatalogSchema,
    },
    {
      id: 'dynamic-workflow.runs',
      scope,
      service: 'po.hub',
      member: 'dynamic_workflow_runs',
      kind: 'channel',
      direction: 'server-to-client',
      description: 'Tracked workflow state for one session, without callback source or input/output data.',
      input: DynamicWorkflowSnapshotSchema,
    },
  ]),
});
export default apiContracts;
