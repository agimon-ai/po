import { defineServiceContract } from '@agimon-ai/po-core/serverPlugin';
import { PoWorkflowDefinitionRefSchema, PoWorkflowRunRefSchema } from '@agimon-ai/po-core/workflow';
import { Type } from 'typebox';

import type { WorktreeWorkflows } from '../services/worktreeWorkflows/type';

export const PO_GIT_WORKFLOWS_SERVICE = 'po/git-workflows';
export const GIT_WORKFLOWS_CONTRACT = defineServiceContract<WorktreeWorkflows>()('po/git-workflows', {
  scope: 'session',
  description:
    'Starts a repository workflow in its own worktree session; retrying the same attemptId never recreates uncertain work.',
});

const Text = Type.String({ minLength: 1 });
const O = Type.Optional;
const Binding = O(Type.Unknown());
export const WorktreeWorkflowAttemptSchema = Type.Object({
  attemptId: Text,
  fingerprint: Text,
  launcherSessionId: Text,
  branch: Text,
  definition: O(PoWorkflowDefinitionRefSchema),
  createdAt: Text,
  state: Type.Union(
    ['reserved', 'spawned', 'admitting', 'admitted', 'retained', 'closed', 'rejected'].map((state) =>
      Type.Literal(state),
    ),
  ),
  worktreeId: O(Text),
  sessionId: O(Text),
  admission: O(
    Type.Union([
      Type.Object({ attemptId: Text, admissionId: Text, state: Type.Literal('pending'), binding: Binding }),
      Type.Object({ attemptId: Text, admissionId: Text, state: Type.Literal('rejected'), errors: Type.Array(Text) }),
      Type.Object({
        attemptId: Text,
        admissionId: Text,
        state: Type.Literal('registered'),
        run: PoWorkflowRunRefSchema,
        binding: Binding,
      }),
    ]),
  ),
});

/** Model-facing repository launch only. Trusted overrides and allocation never cross this boundary. */
export const StartWorktreeWorkflowSchema = Type.Object(
  {
    key: Text,
    attemptId: O(Text),
    branch: O(Text),
    sparseProfile: O(Text),
    inputs: O(Type.Record(Type.String(), Type.String())),
  },
  { additionalProperties: false },
);
