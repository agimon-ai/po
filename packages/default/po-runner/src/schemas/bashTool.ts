import { type Static, Type } from 'typebox';

import { MAX_SEQUENCE_COMMANDS, MAX_SEQUENCE_COMMAND_LENGTH } from '../constants/runnerSequence';

/** Replaces pi's built-in `bash` tool. Descriptions are agent-facing prompt copy. */
export const BashParamsSchema = Type.Object({
  command: Type.Array(Type.String({ minLength: 1, maxLength: MAX_SEQUENCE_COMMAND_LENGTH }), {
    minItems: 1,
    maxItems: MAX_SEQUENCE_COMMANDS,
    description:
      'Bash commands to run in order, stopping on first failure. Use a one-item array for one command. Each command gets a full log; return all log paths and only the last executed result. Do not pipe or redirect output to a file, head, or tail. Logs are saved automatically and returned output is bounded.',
  }),
  expectedExitCodes: Type.Optional(
    Type.Array(Type.Integer({ minimum: 0, maximum: 255 }), {
      minItems: 1,
      maxItems: MAX_SEQUENCE_COMMANDS,
      description:
        'One additional accepted exit code per command, in order. Zero always succeeds. Use [1, 0] for a search where no matches are expected followed by a command requiring zero. Omitted positions require zero.',
    }),
  ),
  timeout: Type.Optional(
    Type.Number({ description: 'Timeout in seconds for each command (optional, no default timeout)' }),
  ),
  background: Type.Optional(
    Type.Boolean({
      description:
        'Start a long-lived service (dev server, watcher) in the background immediately. It does not hold the turn open. You are notified on exit, including errors. Omit for tests and builds, even slow ones: they move to the background after 60 seconds on their own and wake you when they finish.',
    }),
  ),
  interactive: Type.Optional(
    Type.Boolean({
      description:
        'Run only the last command under a pseudo terminal when it needs input. Earlier commands are noninteractive. Send input to the last stage runner ID with runner.input in code mode, or po-runner input without code mode.',
    }),
  ),
  name: Type.Optional(
    Type.String({
      description: 'Preferred runner name if the command ends up in the background. A name in use gets a suffix.',
    }),
  ),
});

export type BashParams = Static<typeof BashParamsSchema>;
