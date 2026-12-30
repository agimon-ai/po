import { Type, type Static } from 'typebox';

export const DiscoverToolSchema = Type.Object({
  namespace: Type.Optional(Type.String({ description: 'Show the full TypeScript declarations of one namespace.' })),
  query: Type.Optional(Type.String({ description: 'Find matching members across every namespace.' })),
});
export type DiscoverToolParams = Static<typeof DiscoverToolSchema>;

export const MIN_EXEC_TIMEOUT_MS = 1_000;
export const DEFAULT_EXEC_TIMEOUT_MS = 30 * 60_000;
export const MAX_EXEC_TIMEOUT_MS = 2 * 60 * 60_000;
export const REMOTE_DEFAULT_EXEC_TIMEOUT_MS = 15_000;
export const REMOTE_MAX_EXEC_TIMEOUT_MS = 30_000;
export const ExecToolSchema = Type.Object({
  code: Type.String({
    description:
      'TypeScript body of an async function. Top-level await and return work. The returned value, console output and image() calls come back.',
  }),
  args: Type.Optional(
    Type.Unknown({ description: 'Input for this run, bound as global `args` (undefined if omitted).' }),
  ),
  timeoutMs: Type.Optional(
    Type.Integer({
      minimum: MIN_EXEC_TIMEOUT_MS,
      maximum: MAX_EXEC_TIMEOUT_MS,
      description: 'Deadline in milliseconds. Default 1800000 (30 minutes), maximum 2 hours.',
    }),
  ),
  background: Type.Optional(
    Type.Boolean({
      description: 'Main agent only. Return the run ID now; one completion message follows. Approvals run unattended.',
    }),
  ),
});
export type ExecToolParams = Static<typeof ExecToolSchema>;

export const RemoteExecToolSchema = Type.Object({
  code: Type.String({
    description:
      'Plain JavaScript body of an async function. Top-level await and return work. The returned value, console output and image() calls come back.',
  }),
  timeoutMs: Type.Optional(
    Type.Integer({
      minimum: MIN_EXEC_TIMEOUT_MS,
      maximum: REMOTE_MAX_EXEC_TIMEOUT_MS,
      description: 'Foreground deadline in milliseconds. Default 15000 (15 seconds), maximum 30000 (30 seconds).',
    }),
  ),
});
export type RemoteExecToolParams = Static<typeof RemoteExecToolSchema>;

export const ExecCancelToolSchema = Type.Object({
  id: Type.String({ minLength: 1, description: 'The background run ID returned by exec.' }),
  reason: Type.Optional(Type.String({ maxLength: 256 })),
});
export type ExecCancelToolParams = Static<typeof ExecCancelToolSchema>;

export const RunScriptToolSchema = Type.Object({
  path: Type.String({
    minLength: 1,
    description:
      'The saved .ts script to run: an absolute path such as the one exec reported, or a specifier such as session:exec-3.',
  }),
  args: ExecToolSchema.properties.args,
  timeoutMs: ExecToolSchema.properties.timeoutMs,
  background: ExecToolSchema.properties.background,
});
export type RunScriptToolParams = Static<typeof RunScriptToolSchema>;
