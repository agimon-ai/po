import { z } from 'zod';

export const severitySchema = z.enum(['error', 'warn', 'off']);

export const ruleOptionsSchema = z.record(z.string(), z.json());

/** A scalar changes severity only; a tuple also replaces the complete option object. */
export const ruleSettingSchema = z.union([severitySchema, z.tuple([severitySchema, ruleOptionsSchema])]);

export const ruleDefinitionSchema = z.object({
  rule: z.string(),
  rationale: z.string(),
  preflight: z.boolean().optional(),
  passExamples: z.array(z.string()).optional(),
  failExamples: z.array(z.string()).optional(),
});
export const patternDefinitionSchema = z.object({
  description: z.string(),
  includes: z.array(z.string()),
});

export const boundaryConfigSchema = z.object({
  id: z.string().optional(),
  name: z.string(),
  pattern: z.string(),
  allowedImports: z.array(z.string()).optional(),
});

export const overrideConfigSchema = z.object({
  files: z.array(z.string()),
  rules: z.record(z.string(), ruleSettingSchema),
});

const ruleIdSchema = z.string().regex(/^[\w.-]{1,128}$/u);
const factTextSchema = z.string().min(1).max(512);
const reviewProseSchema = z.string().min(1).max(4000);

/**
 * A prose rule for any reviewed operation. `match.subject` names the domain (`email.send`, `release.publish`);
 * every `match.facts` key must be present and match one of its case-insensitive globs (`*` matches any value).
 * `before` is checked before the operation runs, `after` against its rendered result.
 */
export const reviewRuleSchema = z
  .object({
    severity: z.enum(['error', 'warn', 'human']),
    match: z
      .object({
        subject: ruleIdSchema,
        facts: z
          .record(z.string().regex(/^[\w.-]{1,64}$/u), z.union([factTextSchema, z.array(factTextSchema).min(1)]))
          .optional(),
      })
      .strict(),
    before: reviewProseSchema.optional(),
    after: reviewProseSchema.optional(),
    unavailable: z.enum(['allow', 'block']).optional(),
    escalateAfter: z.number().int().min(1).max(10).optional(),
    /** provider/modelId tried before the configured review models. */
    model: z
      .string()
      .regex(/^[^/\s]+\/.+$/u)
      .optional(),
  })
  .strict()
  .refine((rule) => rule.before !== undefined || rule.after !== undefined, {
    message: 'A review rule needs before, after, or both.',
  })
  .refine((rule) => rule.severity !== 'human' || (rule.before !== undefined && rule.after === undefined), {
    message: 'A human rule needs before and cannot have after: the person decides before the operation runs.',
  })
  .refine((rule) => rule.unavailable === undefined || rule.severity === 'error', {
    message: 'unavailable is only accepted on error rules.',
  })
  .refine((rule) => rule.escalateAfter === undefined || rule.severity === 'error', {
    message: 'escalateAfter is only accepted on error rules.',
  });

export const reviewRuleSettingSchema = z.union([z.literal('off'), reviewRuleSchema]);

export const vibeLintConfigSchema = z.object({
  root: z.boolean().optional(),
  plugins: z.array(z.string()).optional(),
  extends: z.array(z.string()).optional(),
  patterns: z.record(z.string(), patternDefinitionSchema).optional(),
  rules: z.record(z.string(), ruleSettingSchema).optional(),
  overrides: z.array(overrideConfigSchema).optional(),
  boundaries: z.array(boundaryConfigSchema).optional(),
  // Glob patterns matched relative to configRoot; "!" prefix re-includes (last match wins)
  ignore: z.array(z.string()).optional(),
  /** Review rules for any operation, by id. */
  reviews: z.record(ruleIdSchema, reviewRuleSettingSchema).optional(),
  // CLI reviewer configuration is not used by the Po runtime.
  llm: z.unknown().optional(),
});
