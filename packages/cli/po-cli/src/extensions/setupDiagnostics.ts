import { projectHarnessEnvironment } from '@agimon-ai/po-config/harnessState';
import type { PoHeadlessSelection } from '@agimon-ai/po-core/headless';
import { PO_HELP_WHEN as HELP_WHEN } from '@agimon-ai/po-core/help';
import { defineTool } from '@agimon-ai/po-core/serverPlugin';
import { Type } from 'typebox';

import { cliHost } from '../bin/hostBootstrap';
import { collectDoctorReport } from '../cli/commands/doctor';

// web-plugin-tool-renderers: ignore diagnose_setup (a Help-mode tool: po-help's HelpStatusCard claims and draws it on web and phone)
export const DIAGNOSE_SETUP_NAME = 'diagnose_setup';
export interface SetupDiagnosticScope {
  repoRoot: string;
  cwd: string;
  environment: Readonly<Record<string, string | undefined>>;
  selection: Pick<PoHeadlessSelection, 'preset' | 'domains' | 'profile'>;
}

const guidance: Readonly<Record<string, string>> = {
  'config.yaml': 'help-how-to-config',
  'presets.yaml': 'help-how-to-preset',
  'domains.yaml': 'help-how-to-domain',
  'profiles.yaml': 'help-how-to-profile',
};

export function createSetupDiagnosticsTool(
  readScope: () => SetupDiagnosticScope,
  authorize: (signal?: AbortSignal) => AbortSignal,
) {
  return defineTool({
    name: DIAGNOSE_SETUP_NAME,
    effect: 'read',
    description:
      "Check this session's saved configuration, installed packages, and the global web build without changing anything. Returns scoped check results and the relevant setup guidance, never configuration values or credentials.",
    parameters: Type.Object({}, { additionalProperties: false }),
    when: HELP_WHEN,
    executionMode: 'serial',
    async execute(_input, execution) {
      const signal = authorize(execution.signal);
      const scope = readScope();
      const environment = projectHarnessEnvironment(
        {
          root: scope.repoRoot,
          preset: scope.selection.preset,
          domains: [...scope.selection.domains],
          profile: scope.selection.profile,
        },
        { ...scope.environment },
        cliHost.path,
      );
      const report = await collectDoctorReport(environment, scope.cwd);
      signal.throwIfAborted();
      authorize(execution.signal);
      const result = {
        scope: 'current-session',
        configurationRoot: report.repoRoot,
        appliedSelection: {
          preset: scope.selection.preset,
          domains: [...scope.selection.domains],
          profile: scope.selection.profile,
        },
        status: report.problems === 0 && report.skipped.length === 0 ? 'checks-passed' : 'issues-found',
        checks: report.sections.map((section) => ({
          area: section.label,
          status: section.problems.length ? 'failed' : 'passed',
          problemCount: section.problems.length,
          guidance: guidance[section.label] ?? 'help-how-to-help',
        })),
        skipped: report.skipped,
        limitations:
          'These are saved configuration and installation checks, not a network authentication or agent health test. Error text and configuration values are omitted to protect credentials. Inspect a failed area with its package guidance before proposing a repair.',
      };
      return { content: [{ type: 'text', text: JSON.stringify(result, null, 2) }], details: result };
    },
  });
}
