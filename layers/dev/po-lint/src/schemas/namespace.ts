import { z } from 'zod';

const filesSchema = z.array(z.string().min(1).max(4096)).min(1).max(100);
export const checkInputSchema = z
  .object({ files: filesSchema, mode: z.enum(['rules', 'preflight', 'full']).optional() })
  .strict();
export const patternsInputSchema = z.object({ files: filesSchema }).strict();
