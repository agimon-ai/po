import type { Path } from 'effect';
import { minimatch } from 'minimatch';

import { COVERAGE_MESSAGE, COVERAGE_RULE_ID } from '../../constants/coverage';
import type {
  IBoundaryResolver,
  IPreflightChecker,
  IRuleResolver,
  PreflightDiagnostic,
  ResolvedConfig,
  RuleOptions,
  Severity,
} from '../../types/vibeLint';
import { normalizePath } from '../boundaryResolver';
import { matchesOverride, RuleResolver } from '../ruleResolver';

const EMPTY_RULE_OPTIONS: Readonly<RuleOptions> = Object.freeze({});

export class PreflightChecker implements IPreflightChecker {
  constructor(
    private readonly path: Path.Path,
    private boundaryResolver: IBoundaryResolver,
    private ruleResolver: IRuleResolver = new RuleResolver(path),
  ) {}

  async check(filePath: string, config: ResolvedConfig): Promise<PreflightDiagnostic[]> {
    const diagnostics: PreflightDiagnostic[] = [];

    // 1. Coverage check
    const coverageSeverity = this.getCoverageSeverity(config);
    if (coverageSeverity) {
      const covered = this.isFileCovered(filePath, config);
      if (!covered) {
        diagnostics.push({
          ruleId: COVERAGE_RULE_ID,
          severity: coverageSeverity,
          message: COVERAGE_MESSAGE,
        });
      }
    }

    // 2. Preflight rules , resolve all rules for this file, filter preflight: true
    const resolvedRules = this.ruleResolver.resolve(filePath, config);
    const boundary = this.boundaryResolver.resolve(filePath, config.boundaries, config.configRoot);
    for (const [ruleId, rule] of resolvedRules) {
      if (!rule.definition.preflight) continue;

      // Rules with a check function: only fire if check returns an error message
      if (rule.definition.check) {
        const started = performance.now();
        try {
          const errorMessage = await rule.definition.check(filePath, config.configRoot, {
            boundary,
            options: rule.options ?? EMPTY_RULE_OPTIONS,
          });
          if (errorMessage)
            diagnostics.push({
              ruleId,
              severity: rule.severity,
              message: errorMessage,
              rationale: rule.definition.rationale,
              durationMs: performance.now() - started,
            });
        } catch (error) {
          diagnostics.push({
            ruleId,
            severity: 'error',
            message: `Rule "${ruleId}" failed: ${error instanceof Error ? error.message : String(error)}`,
            durationMs: performance.now() - started,
            failed: true,
          });
        }
        continue;
      }

      // Rules without check: always fire (backward compat)
      diagnostics.push({
        ruleId,
        severity: rule.severity,
        message: rule.definition.rule,
        rationale: rule.definition.rationale,
      });
    }

    return diagnostics;
  }

  private getCoverageSeverity(config: ResolvedConfig): Severity | null {
    const explicit = config.rules.get(COVERAGE_RULE_ID);
    if (explicit === 'off') return null;
    if (explicit) return explicit;
    return 'warn'; // default
  }

  private isFileCovered(filePath: string, config: ResolvedConfig): boolean {
    const normalizedPath = normalizePath(this.path, filePath, config.configRoot);

    // Check boundaries
    if (this.boundaryResolver.resolve(filePath, config.boundaries, config.configRoot)) {
      return true;
    }

    // Check config-level patterns
    for (const pattern of Object.values(config.patterns ?? {})) {
      if (pattern.includes.some((glob) => minimatch(normalizedPath, glob))) {
        return true;
      }
    }

    // Check plugin patterns
    for (const plugin of config.plugins) {
      if (!plugin.patterns) continue;
      for (const pattern of Object.values(plugin.patterns)) {
        if (pattern.includes.some((glob) => minimatch(normalizedPath, glob))) {
          return true;
        }
      }
    }

    // Check overrides
    for (const override of config.overrides) {
      if (matchesOverride(this.path, filePath, config.configRoot, override)) {
        return true;
      }
    }

    return false;
  }
}
