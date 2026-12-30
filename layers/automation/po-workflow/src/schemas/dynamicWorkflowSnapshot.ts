import { Type } from 'typebox';

const state = Type.Union(
  ['pending', 'running', 'completed', 'failed', 'stopped', 'skipped'].map((value) => Type.Literal(value)),
);
const time = Type.Optional(Type.Number());
const phase = Type.Object({
  key: Type.String(),
  label: Type.String(),
  status: state,
  executionStatus: state,
  startedAt: time,
  finishedAt: time,
  error: Type.Optional(Type.String()),
  agents: Type.Array(
    Type.Object({
      runId: Type.String(),
      status: Type.Union(['running', 'completed', 'failed', 'stopped'].map((value) => Type.Literal(value))),
    }),
  ),
});
const shape = Type.Object({
  key: Type.String(),
  label: Type.String(),
  kind: Type.Union(['step', 'sequence', 'parallel', 'branch', 'foreach'].map((value) => Type.Literal(value))),
  children: Type.Array(Type.Ref('#/$defs/Shape')),
});
export const DynamicWorkflowSnapshotSchema = Type.Object(
  {
    version: Type.Literal(1),
    revision: Type.Number(),
    sessionId: Type.String(),
    runs: Type.Array(
      Type.Object({
        key: Type.String(),
        workflowId: Type.String(),
        label: Type.String(),
        status: state,
        executionStatus: state,
        startedAt: Type.Number(),
        finishedAt: time,
        error: Type.Optional(Type.String()),
        shape: Type.Ref('#/$defs/Shape'),
        groups: Type.Array(
          Type.Object({
            key: Type.String(),
            label: Type.String(),
            concurrency: Type.Optional(Type.Number()),
            total: Type.Number(),
            truncated: Type.Boolean(),
            counts: Type.Object({
              pending: Type.Number(),
              running: Type.Number(),
              completed: Type.Number(),
              failed: Type.Number(),
              stopped: Type.Number(),
              skipped: Type.Number(),
            }),
            items: Type.Array(
              Type.Object({
                key: Type.String(),
                label: Type.String(),
                index: Type.Number(),
                status: state,
                phases: Type.Array(phase),
              }),
            ),
          }),
        ),
      }),
    ),
  },
  { $defs: { Shape: shape } },
);
