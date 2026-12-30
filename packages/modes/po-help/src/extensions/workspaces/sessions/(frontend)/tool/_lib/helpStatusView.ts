/**
 * The help_status and diagnose_setup reports as the card's view models. Both
 * tools return their report as JSON text; a field that is missing or
 * malformed is left out, and output that does not parse keeps its raw lines.
 */

/** How many lines of unparsed output the card shows before "N more lines", as the web card does. */
export const HELP_PREVIEW_LINES = 12;

/** How many names a capability list shows on expand before "and N more". */
export const HELP_LIST_LIMIT = 10;

export type HelpActivation = 'inactive' | 'activating' | 'active' | 'degraded';

export interface HelpCapabilityRow {
  name: string;
  source?: string;
  active: boolean;
  description?: string;
  reason?: string;
}

export interface HelpDiagnosticRow {
  code: string;
  source?: string;
}

export interface HelpPackageFailureRow {
  packageName: string;
  scope?: string;
  stage?: string;
  reason?: string;
  previous?: string;
}

export interface HelpStatusView {
  kind: 'status';
  activation: HelpActivation;
  /** Null while the session is still resolving its skills. */
  skillCount: number | null;
  toolCount?: number;
  skills: HelpCapabilityRow[];
  tools: HelpCapabilityRow[];
  diagnostics: HelpDiagnosticRow[];
  packages: HelpPackageFailureRow[];
  truncated: boolean;
}

export interface SetupCheckRow {
  area: string;
  passed: boolean;
  problemCount?: number;
  guidance?: string;
}

export interface SetupReportView {
  kind: 'setup';
  passed: boolean;
  preset?: string;
  domains: string[];
  profile?: string;
  checks: SetupCheckRow[];
  skipped: string[];
  limitations?: string;
}

export interface HelpTextView {
  kind: 'text';
  lines: string[];
}

export type HelpToolView = HelpStatusView | SetupReportView | HelpTextView;

export interface HelpFigure {
  label: string;
  value: string;
  tone: 'text' | 'warning' | 'error';
}

const ACTIVATIONS: ReadonlySet<string> = new Set(['inactive', 'activating', 'active', 'degraded']);

const isRecord = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

const count = (value: unknown): number | undefined =>
  typeof value === 'number' && Number.isInteger(value) && value >= 0 ? value : undefined;

const text = (value: unknown): string | undefined =>
  typeof value === 'string' && value.trim() !== '' ? value.trim() : undefined;

const records = (value: unknown): Record<string, unknown>[] => (Array.isArray(value) ? value.filter(isRecord) : []);

/** The tool's output as lines, blank lines dropped, as the web card shows them. */
export function helpOutputLines(output: string): string[] {
  return output.split('\n').filter((line) => line.trim() !== '');
}

function capabilities(value: unknown): HelpCapabilityRow[] {
  return records(value).flatMap((raw) => {
    const name = text(raw.name);
    if (name === undefined) return [];
    const source = text(raw.source);
    const reason = text(raw.reason);
    const description = text(raw.description);
    return [
      {
        name,
        active: raw.active === true,
        ...(source ? { source } : {}),
        ...(reason ? { reason } : {}),
        ...(description && { description }),
      },
    ];
  });
}

function parseStatus(raw: Record<string, unknown>): HelpStatusView | null {
  const activation = text(raw.activation);
  if (activation === undefined || !ACTIVATIONS.has(activation)) return null;
  const counts = isRecord(raw.counts) ? raw.counts : {};
  const toolCount = count(counts.tools);
  return {
    kind: 'status',
    activation: activation as HelpActivation,
    skillCount: count(counts.skills) ?? null,
    ...(toolCount === undefined ? {} : { toolCount }),
    skills: capabilities(raw.skills),
    tools: capabilities(raw.tools),
    diagnostics: records(raw.diagnostics).flatMap((entry) => {
      const code = text(entry.code);
      if (code === undefined) return [];
      const source = text(entry.source);
      return [{ code, ...(source ? { source } : {}) }];
    }),
    packages: records(raw.packages).flatMap((entry) => {
      const packageName = text(entry.packageName);
      if (packageName === undefined) return [];
      const fields = { scope: text(entry.scope), stage: text(entry.stage), reason: text(entry.reason) };
      const previous = text(entry.previous);
      return [
        {
          packageName,
          ...Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined)),
          ...(previous && previous !== 'none' ? { previous } : {}),
        },
      ];
    }),
    truncated: raw.truncated === true,
  };
}

function parseSetup(raw: Record<string, unknown>): SetupReportView | null {
  const status = text(raw.status);
  if (status !== 'checks-passed' && status !== 'issues-found') return null;
  const selection = isRecord(raw.appliedSelection) ? raw.appliedSelection : {};
  const preset = text(selection.preset);
  const profile = text(selection.profile);
  const limitations = text(raw.limitations);
  return {
    kind: 'setup',
    passed: status === 'checks-passed',
    ...(preset ? { preset } : {}),
    domains: Array.isArray(selection.domains) ? selection.domains.flatMap((value) => text(value) ?? []) : [],
    ...(profile ? { profile } : {}),
    checks: records(raw.checks).flatMap((entry) => {
      const area = text(entry.area);
      if (area === undefined) return [];
      const problemCount = count(entry.problemCount);
      const guidance = text(entry.guidance);
      return [
        {
          area,
          passed: entry.status === 'passed',
          ...(problemCount === undefined ? {} : { problemCount }),
          ...(guidance ? { guidance } : {}),
        },
      ];
    }),
    skipped: Array.isArray(raw.skipped) ? raw.skipped.flatMap((value) => text(value) ?? []) : [],
    ...(limitations ? { limitations } : {}),
  };
}

/** The report a help diagnostic tool returned, or its raw lines when the output is not a report. */
export function helpToolView(output: string): HelpToolView {
  let parsed: unknown;
  try {
    parsed = JSON.parse(output);
  } catch {
    return { kind: 'text', lines: helpOutputLines(output) };
  }
  if (isRecord(parsed)) {
    const view = parseStatus(parsed) ?? parseSetup(parsed);
    if (view !== null) return view;
  }
  return { kind: 'text', lines: helpOutputLines(output) };
}

type Translate = (key: string, fallback: string, vars?: Readonly<Record<string, string | number>>) => string;
const english: Translate = (_key, fallback, vars) =>
  fallback.replace(/\{(\w+)\}/g, (match, key: string) => String(vars?.[key] ?? match));

/** The header's primary piece: what the report concluded. */
export function helpHeadline(view: HelpStatusView | SetupReportView, t: Translate = english): string {
  if (view.kind === 'setup') {
    if (view.passed) return t('help.ui.checksPassed', 'Checks passed');
    const failed = view.checks.filter((check) => !check.passed).length;
    return failed > 0
      ? failed === 1
        ? t('help.ui.areaFailed', '{count} area failed', { count: failed })
        : t('help.ui.areasFailed', '{count} areas failed', { count: failed })
      : t('help.ui.issuesFound', 'Issues found');
  }
  const label: Record<HelpActivation, string> = {
    inactive: t('help.ui.helpOff', 'Help off'),
    activating: t('help.ui.helpActivating', 'Help activating'),
    active: t('help.ui.helpActive', 'Help active'),
    degraded: t('help.ui.helpDegraded', 'Help degraded'),
  };
  return label[view.activation];
}

/** The key figures shown while the card is collapsed. */
export function helpFigures(view: HelpStatusView | SetupReportView, t: Translate = english): HelpFigure[] {
  if (view.kind === 'setup') {
    const failed = view.checks.filter((check) => !check.passed).length;
    return [
      {
        label: t('help.ui.checksPassed', 'Checks passed'),
        value: `${String(view.checks.length - failed)}/${String(view.checks.length)}`,
        tone: 'text',
      },
      { label: t('help.ui.failed', 'Failed'), value: String(failed), tone: failed > 0 ? 'error' : 'text' },
      ...(view.skipped.length > 0
        ? [{ label: t('help.ui.skipped', 'Skipped'), value: String(view.skipped.length), tone: 'warning' as const }]
        : []),
    ];
  }
  if (view.activation === 'inactive') return [];
  return [
    {
      label: t('help.ui.skills', 'Skills'),
      value: view.skillCount === null ? t('help.ui.pending', 'pending') : String(view.skillCount),
      tone: 'text',
    },
    ...(view.toolCount === undefined
      ? []
      : [{ label: t('help.ui.tools', 'Tools'), value: String(view.toolCount), tone: 'text' as const }]),
    ...(view.diagnostics.length > 0
      ? [
          {
            label: t('help.ui.diagnostics', 'Diagnostics'),
            value: String(view.diagnostics.length),
            tone: 'warning' as const,
          },
        ]
      : []),
    ...(view.packages.length > 0
      ? [
          {
            label: t('help.ui.failedPackages', 'Failed packages'),
            value: String(view.packages.length),
            tone: 'error' as const,
          },
        ]
      : []),
  ];
}

/** A quiet sentence for the states that have no figures to explain themselves. */
export function helpStateNote(view: HelpStatusView, t: Translate = english): string | undefined {
  if (view.activation === 'inactive')
    return t('help.ui.helpModeIsOffInThisSession', 'Help mode is off in this session.');
  if (view.activation === 'activating')
    return t('help.ui.skillsAreCountedOnceTheSessionIsReady', 'Skills are counted once the session is ready.');
  return undefined;
}

/** Whether the card has detail to show on expand. */
export function helpHasDetail(view: HelpStatusView | SetupReportView): boolean {
  if (view.kind === 'setup') return view.checks.length > 0 || view.skipped.length > 0 || view.limitations !== undefined;
  return (
    view.skills.length > 0 ||
    view.tools.length > 0 ||
    view.diagnostics.length > 0 ||
    view.packages.length > 0 ||
    view.truncated
  );
}
