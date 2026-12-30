import type { z } from 'zod';

import type {
  severitySchema,
  ruleOptionsSchema,
  ruleSettingSchema,
  ruleDefinitionSchema,
  patternDefinitionSchema,
  boundaryConfigSchema,
  overrideConfigSchema,
  vibeLintConfigSchema,
  reviewRuleSchema,
  reviewRuleSettingSchema,
} from '../schemas/vibeLint';

export type Severity = z.infer<typeof severitySchema>;

export type RuleOptions = z.infer<typeof ruleOptionsSchema>;

/** A scalar changes severity only; a tuple also replaces the complete option object. */
export type RuleSetting = z.infer<typeof ruleSettingSchema>;
export type RuleDefinition = z.infer<typeof ruleDefinitionSchema> & {
  enrichContext?: (files: string[], configRoot: string) => Promise<ContextEnrichment | null>;
  check?: (filePath: string, configRoot: string, context?: RuleCheckContext) => string | null | Promise<string | null>;
};

/** Rules invoked directly by synchronous workspace checks. */
export type SyncRuleDefinition = Omit<RuleDefinition, 'check'> & {
  check?: (...args: Parameters<NonNullable<RuleDefinition['check']>>) => string | null;
};

export interface RuleCheckContext {
  boundary: BoundaryMatch | null;
  /** Deterministically normalized options resolved for this rule and file. */
  options?: Readonly<RuleOptions>;
}

export type PatternDefinition = z.infer<typeof patternDefinitionSchema>;

export interface ContextEnrichment {
  text: string;
  screenshotPaths?: string[];
}

/**
 * A named preset a config selects through `extends`. Carrying boundaries and
 * overrides here lets a plugin own an architecture in full, instead of every
 * consuming package restating the same layer graph in its own YAML.
 */
export interface PluginConfigPreset {
  rules: Record<string, RuleSetting>;
  boundaries?: BoundaryConfig[];
  overrides?: OverrideConfig[];
}

export interface VibeLintPlugin {
  name: string;
  rules: Record<string, RuleDefinition>;
  patterns?: Record<string, PatternDefinition>;
  configs?: Record<string, PluginConfigPreset>;
}

export type BoundaryConfig = z.infer<typeof boundaryConfigSchema>;

export type OverrideConfig = z.infer<typeof overrideConfigSchema>;

export type VibeLintConfig = z.infer<typeof vibeLintConfigSchema>;

export type ReviewRule = z.infer<typeof reviewRuleSchema>;
export type ReviewRuleSetting = z.infer<typeof reviewRuleSettingSchema>;

export interface LocatedConfig {
  config: VibeLintConfig;
  directory: string;
}

export type ResolvedOverride = OverrideConfig & { directory?: string };

export interface ResolvedConfig {
  configRoot: string;
  rules: Map<string, Severity>;
  /** Base options resolved across presets and config layers. Missing for legacy programmatic configs. */
  ruleOptions?: Map<string, RuleOptions>;
  overrides: ResolvedOverride[];
  boundaries: BoundaryConfig[];
  ignore: string[];
  plugins: VibeLintPlugin[];
  patterns?: Record<string, PatternDefinition>;
  /** Review rules by id, after later configs replaced earlier ones. */
  reviews?: Record<string, ReviewRuleSetting>;
}

export interface ResolvedRule {
  severity: Severity;
  definition: RuleDefinition;
  pluginName: string;
  options?: RuleOptions;
}

export interface AppliedRule {
  ruleId: string;
  severity: Severity;
  pluginName: string;
  rule: string;
  rationale: string;
  options?: RuleOptions;
  appliesTo: string[];
}

export interface BoundaryMatch {
  boundaryId: string;
  boundary: string;
  name: string;
  pattern: string;
  allowedImports?: string[];
}

export interface Violation {
  attemptsRemaining?: number;
  escalationDue?: boolean;
  reviewers?: string[];
  ruleId: string;
  severity: Severity;
  file: string;
  message: string;
  line?: number;
  /** Hashline anchor (`12#abc`) verified against the reviewed content, so a reader can tell when the line moved. */
  anchor?: string;
}

export interface LlmProviderAttempt {
  tool: string;
  status: 'selected' | 'skipped' | 'failed';
  model?: string;
  reason?: string;
}

/** Token/cost usage reported by the review LLM (best-effort, per provider). */
export interface LlmUsage {
  inputTokens?: number;
  outputTokens?: number;
  costUsd?: number;
}

export interface EvalResult {
  violations: Violation[];
  summary: string;
  boundary?: string;
  boundaryId?: string;
  sessionId?: string;
  filesReviewed: string[];
  /** Requested files left out by design, such as files outside the session's review workspace. */
  skipped?: { file: string; reason: string }[];
  appliedRules?: AppliedRule[];
  /** Canonical files still incomplete. Without this detail a degraded result covers the whole batch. */
  failedFiles?: string[];
  degraded?: boolean;
  degradedReason?: string;
  llmSelectedProvider?: string;
  llmSelectedModel?: string;
  llmAttempts?: LlmProviderAttempt[];
  llmUsage?: LlmUsage;
}

export interface IConfigLoader {
  load(filePath: string): Promise<ResolvedConfig>;
  invalidate(filePath?: string): void;
}

export interface IConfigMerger {
  merge: (configs: LocatedConfig[], plugins: VibeLintPlugin[], configRoot: string) => ResolvedConfig;
}

export interface IPluginResolver {
  resolve: (pluginNames: string[], resolveDirs?: string[]) => Promise<VibeLintPlugin[]>;
  resolveConfig?: (ref: string, resolveFrom: string) => Promise<{ config: VibeLintConfig; resolvedDir: string }>;
}

export interface IRuleResolver {
  resolve(filePath: string, config: ResolvedConfig): Map<string, ResolvedRule>;
}

export interface IPatternResolver {
  resolve(filePath: string, plugins: VibeLintPlugin[]): PatternDefinition[];
}

export interface IBoundaryResolver {
  resolve(filePath: string, boundaries: BoundaryConfig[], configRoot?: string): BoundaryMatch | null;
}

export interface PreflightDiagnostic {
  ruleId: string;
  severity: Severity;
  message: string;
  rationale?: string;
  durationMs?: number;
  failed?: boolean;
}

export interface IPreflightChecker {
  check(filePath: string, config: ResolvedConfig): Promise<PreflightDiagnostic[]>;
}

export interface ReviewStatus {
  pending: { boundaryId: string; files: string[] }[];
  inProgress: number;
}

export interface IBoundaryTracker {
  trackChange(filePath: string, sessionId?: string): void;
  setConfig(config: ResolvedConfig): void;
  onEvalComplete(callback: (result: EvalResult) => void | Promise<void>): () => void;
  flushSession(sessionId: string): Promise<EvalResult[]>;
  getStatus(sessionId?: string): ReviewStatus;
  dispose(): void;
}

export interface BoundaryContext {
  boundaryId: string;
  boundaryName: string;
  configRoot?: string;
}

export interface IEvalEngine {
  evaluateBoundary(
    files: string[],
    rulesPerFile: Map<string, Map<string, ResolvedRule>>,
    boundaryContext?: BoundaryContext,
  ): Promise<EvalResult>;
}

export interface IEvalCache {
  get(key: string): EvalResult | undefined;
  set(key: string, result: EvalResult): void;
  has(key: string): boolean;
  clear(): void;
  load?(configRoot: string): void;
  persist?(configRoot: string): void;
}
