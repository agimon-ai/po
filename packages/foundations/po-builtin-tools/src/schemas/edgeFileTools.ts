import { type Static, Type } from 'typebox';

// Pi's parameter names for write, find and ls, so a model sees the same tool shape on every host.

export const EdgeWriteParamsSchema = Type.Object(
  {
    path: Type.String({ description: 'Path to the file to write in the session workspace (relative or absolute)' }),
    content: Type.String({ description: 'Content to write to the file (at most 1 MiB)' }),
  },
  { additionalProperties: false },
);

export const EdgeFindParamsSchema = Type.Object(
  {
    pattern: Type.String({
      description: "Glob pattern to match files, e.g. '*.ts', '**/*.json', or 'src/**/*.spec.ts'",
    }),
    path: Type.Optional(
      Type.String({ description: 'Directory to search in the session workspace (default: current directory)' }),
    ),
    limit: Type.Optional(Type.Number({ description: 'Maximum number of results (default: 1000)' })),
  },
  { additionalProperties: false },
);

export const EdgeLsParamsSchema = Type.Object(
  {
    path: Type.Optional(
      Type.String({ description: 'Directory to list in the session workspace (default: current directory)' }),
    ),
    limit: Type.Optional(Type.Number({ description: 'Maximum number of entries to return (default: 500)' })),
  },
  { additionalProperties: false },
);

export type EdgeWriteParams = Static<typeof EdgeWriteParamsSchema>;
export type EdgeFindParams = Static<typeof EdgeFindParamsSchema>;
export type EdgeLsParams = Static<typeof EdgeLsParamsSchema>;
