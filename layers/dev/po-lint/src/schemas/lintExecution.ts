import { z } from 'zod';

const path = z
  .string()
  .min(1)
  .max(512)
  .refine(
    (file) =>
      !/[\\:%]/u.test(file) &&
      !Array.from(file).some((char) => char.charCodeAt(0) < 32) &&
      file.split('/').every((part) => part && part !== '.' && part !== '..'),
  );
const files = z
  .array(path)
  .min(1)
  .max(100)
  .refine((items) => new Set(items).size === items.length);
const mode = z.enum(['rules', 'preflight', 'full']);
export const requestSchema = z.strictObject({ files, mode: mode.default('full') });
const identifier = z
  .string()
  .min(1)
  .max(256)
  .refine((value) => value.trim() === value);
const identity = {
  abi: z.literal(1),
  snapshotId: identifier,
  revision: identifier,
  configHash: identifier,
  rulesHash: identifier,
};
const severity = z.enum(['warn', 'error']);
export const snapshotSchema = z.discriminatedUnion('tier', [
  z.strictObject({
    ...identity,
    tier: z.literal('portable'),
    rule: z.literal('lint/coverage@1'),
    severity,
    // Only literal pattern includes, not executable rules or workspace globs.
    includes: z.array(path.regex(/^[a-zA-Z0-9_./-]+$/u)).max(256),
  }),
  z.strictObject({ ...identity, tier: z.literal('project') }),
]);
export const resultSchema = z.strictObject({
  ...identity,
  mode,
  status: z.literal('complete'),
  filesReviewed: files,
  violations: z
    .array(
      z.strictObject({
        file: path,
        severity,
        message: z.string().trim().min(1).max(2048),
        ruleId: z.string().trim().min(1).max(128),
        line: z.number().int().positive().optional(),
      }),
    )
    .max(100),
});
