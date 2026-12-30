import { describe, expect, it, vi } from 'vitest';

import { BoundaryResolver } from '../../src/services/boundaryResolver';
import { PreflightChecker } from '../../src/services/preflightChecker';
import type { ResolvedConfig, RuleDefinition } from '../../src/types/vibeLint';
import { testPath } from '../testPath';

function config(): ResolvedConfig {
  return { configRoot: '/repo', rules: new Map(), overrides: [], boundaries: [], ignore: [], plugins: [] };
}

const checker = new PreflightChecker(testPath, new BoundaryResolver(testPath));
const COVERAGE = 'lint/coverage';

function withRule(definition: RuleDefinition): ResolvedConfig {
  return {
    ...config(),
    rules: new Map([
      [COVERAGE, 'off'],
      ['fixture', 'warn'],
    ]),
    plugins: [{ name: 'fixture-plugin', rules: { fixture: definition } }],
  };
}

describe('preflight coverage and rule dispatch', () => {
  it('warns by default for uncovered files', async () => {
    expect(await checker.check('/repo/src/a.ts', config())).toEqual([
      expect.objectContaining({ ruleId: COVERAGE, severity: 'warn', message: expect.stringContaining('not covered') }),
    ]);
  });

  it('allows an explicit coverage severity or disables coverage', async () => {
    const input = config();
    input.rules.set(COVERAGE, 'error');
    expect(await checker.check('/repo/src/a.ts', input)).toEqual([
      expect.objectContaining({ ruleId: COVERAGE, severity: 'error' }),
    ]);
    input.rules.set(COVERAGE, 'off');
    expect(await checker.check('/repo/src/a.ts', input)).toEqual([]);
  });

  it('counts a matching boundary as covered', async () => {
    const input = config();
    input.boundaries = [{ name: 'service', pattern: 'src/**' }];
    expect(await checker.check('/repo/src/a.ts', input)).toEqual([]);
  });

  it('counts config patterns after ignoring nonmatching patterns', async () => {
    const input = config();
    input.patterns = {
      other: { description: 'other', includes: ['other/**'] },
      service: { description: 'service', includes: ['src/**'] },
    };
    expect(await checker.check('/repo/src/a.ts', input)).toEqual([]);
  });

  it('counts plugin patterns, skipping plugins without patterns', async () => {
    const input = config();
    input.plugins = [
      { name: 'no-pattern', rules: {} },
      { name: 'other', rules: {}, patterns: { other: { description: 'other', includes: ['other/**'] } } },
      { name: 'service', rules: {}, patterns: { service: { description: 'service', includes: ['src/**'] } } },
    ];
    expect(await checker.check('/repo/src/a.ts', input)).toEqual([]);
  });

  it('counts a matching override after a nonmatching override', async () => {
    const input = config();
    input.overrides = [
      { files: ['other/**'], rules: {} },
      { files: ['src/**'], rules: {} },
    ];
    expect(await checker.check('/repo/src/a.ts', input)).toEqual([]);
    expect(await checker.check('/repo/missing.ts', input)).toEqual([expect.objectContaining({ ruleId: COVERAGE })]);
  });

  it('does not invoke non-preflight, disabled, or unknown rules', async () => {
    const check = vi.fn(() => 'must not run');
    const input = withRule({ rule: 'fixture', rationale: 'fixture', check });
    input.rules.set('unknown', 'error');
    expect(await checker.check('/repo/a.ts', input)).toEqual([]);
    input.plugins[0]!.rules.fixture!.preflight = true;
    input.rules.set('fixture', 'off');
    expect(await checker.check('/repo/a.ts', input)).toEqual([]);
    expect(check).not.toHaveBeenCalled();
  });

  it('preserves text-only legacy preflight rules', async () => {
    const input = withRule({
      preflight: true,
      rule: 'Always include this guidance',
      rationale: 'legacy compatibility',
    });
    expect(await checker.check('/repo/a.ts', input)).toEqual([
      {
        ruleId: 'fixture',
        severity: 'warn',
        message: 'Always include this guidance',
        rationale: 'legacy compatibility',
      },
    ]);
  });

  it('awaits a passing check with normalized options and boundary context', async () => {
    const check = vi.fn(async () => null);
    const input = withRule({ preflight: true, rule: 'fixture', rationale: 'fixture', check });
    input.ruleOptions = new Map([['fixture', { feature: true }]]);
    input.boundaries = [{ name: 'service', pattern: '*.ts' }];
    expect(await checker.check('/repo/a.ts', input)).toEqual([]);
    expect(check).toHaveBeenCalledWith('/repo/a.ts', '/repo', {
      boundary: expect.objectContaining({ boundary: 'service' }),
      options: { feature: true },
    });
  });

  it('records a returned finding with the configured severity and elapsed duration', async () => {
    const input = withRule({ preflight: true, rule: 'fixture', rationale: 'reason', check: async () => 'finding' });
    expect(await checker.check('/repo/a.ts', input)).toEqual([
      expect.objectContaining({
        ruleId: 'fixture',
        severity: 'warn',
        rationale: 'reason',
        message: 'finding',
        durationMs: expect.any(Number),
      }),
    ]);
  });

  it.each([new Error('broken'), 'plain failure'])(
    'reports thrown check values as failed diagnostics: %s',
    async (error) => {
      const input = withRule({
        preflight: true,
        rule: 'fixture',
        rationale: 'fixture',
        check: async () => {
          throw error;
        },
      });
      expect(await checker.check('/repo/a.ts', input)).toEqual([
        expect.objectContaining({
          ruleId: 'fixture',
          severity: 'error',
          failed: true,
          message: `Rule "fixture" failed: ${error instanceof Error ? error.message : error}`,
          durationMs: expect.any(Number),
        }),
      ]);
    },
  );
});
