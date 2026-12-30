import { z } from 'zod';

/** The tool input an agent sends, shared by the code-mode members and the direct tools. */
export const StepCompleteInputSchema = z.object({ summary: z.string().max(2000).optional() }).strict();
export const StepFailInputSchema = z.object({ reason: z.string().trim().min(1).max(20000) }).strict();
export const StepFixInputSchema = z
  .object({ restartFrom: z.string().trim().min(1), reason: z.string().trim().min(1).max(20000) })
  .strict();
