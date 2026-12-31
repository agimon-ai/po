import { Schema as S } from 'effect';

import { closedStruct } from './workflowSchema';

/** The tool input an agent sends, shared by the code-mode members and the direct tools. */
export const StepCompleteInputSchema = closedStruct({ summary: S.optional(S.String.check(S.isMaxLength(2000))) });
export const StepFailInputSchema = closedStruct({ reason: S.Trim.check(S.isMinLength(1)).check(S.isMaxLength(20000)) });
export const StepFixInputSchema = closedStruct({
  restartFrom: S.Trim.check(S.isMinLength(1)),
  reason: S.Trim.check(S.isMinLength(1)).check(S.isMaxLength(20000)),
});
