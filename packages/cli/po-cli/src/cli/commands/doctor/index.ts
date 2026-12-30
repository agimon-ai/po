import { cliHost } from '../../../bin/hostBootstrap';
import { resolvePoConfigurationRoot } from '../../../composition/repository';
import { cliText } from '../../locale';
import { resolveInheritedModes, resolveInheritedPreset } from '../../matrixOptions';
import { wantsHelp } from '../../router';
import { colorEnabled, createPalette } from '../../terminalStyle';
import { syncReadiness } from '../sync';
import { collectConfigProblemsAsync } from './configProblems';
import { doctorHelp } from './help';

export { collectConfigProblemsAsync, formatConfigDiagnostic, type ConfigProblemsReport } from './configProblems';

const DOCTOR_COMMAND = 'doctor';
const HARNESS_ROOT_ENV = 'PO_ROOT';
const LABEL_WIDTH = 14;

export interface DoctorOutput {
  isTTY?: boolean;
  write(chunk: string): void;
}

/** One checked area and what it found. Empty problems means the section passed. */
interface Section {
  label: string;
  problems: string[];
}

function formatSection(section: Section): string {
  const labels: Record<string, string> = {
    environment: cliText('cli.doctor.environment', 'environment'),
    packages: cliText('cli.doctor.packages', 'packages'),
    'web build': cliText('cli.doctor.webBuild', 'web build'),
    installation: cliText('cli.doctor.installation', 'installation'),
  };
  const label = (labels[section.label] ?? section.label).padEnd(LABEL_WIDTH);
  if (section.problems.length === 0) return `${label}${cliText('cli.doctor.ok', 'ok')}\n`;
  return `${label}${section.problems.length === 1 ? cliText('cli.doctor.failed', 'FAILED') : cliText('cli.doctor.problemCount', '{value1} problem(s)', { value1: String(section.problems.length) })}\n${section.problems
    .map((problem) => `  ${problem}\n`)
    .join('')}`;
}

function messageOf(error: unknown): string {
  return error instanceof Error ? error.message : String(error);
}

/** Runs one check, turning the throw a strict parser uses into a reported problem. */
function check(run: () => void): string[] {
  try {
    run();
    return [];
  } catch (error) {
    return [messageOf(error)];
  }
}

/**
 * Reports what is wrong with a Po installation without changing anything.
 *
 * The strict counterpart to `po sync`, which tolerates unknown config keys
 * so a build cannot break over one. Everything `sync --check` reports is
 * reported here too, so this is the one command to run when something is off.
 */
export async function runDoctor(
  args: string[],
  environment: Record<string, string | undefined> = process.env,
  currentDirectory = process.cwd(),
  output: DoctorOutput = process.stdout,
): Promise<number> {
  if (wantsHelp(args.slice(1))) {
    output.write(doctorHelp());
    return 0;
  }
  const { sections, problems, skipped } = await collectDoctorReport(environment, currentDirectory);
  const palette = createPalette(colorEnabled(output, environment));
  output.write(palette.heading(cliText('cli.doctor.configuration', 'Configuration')) + '\n');
  for (const section of sections) {
    if (section.label === 'installation' || section.label === 'packages')
      output.write(palette.heading(cliText('cli.doctor.runtime', 'Runtime')) + '\n');
    output.write(formatSection(section));
  }
  if (problems === 0) {
    output.write(cliText('cli.doctor.noProblems', '\nno problems found\n'));
    return 0;
  }
  output.write(cliText('cli.doctor.foundProblems', '\n{value1} problem(s) found\n', { value1: String(problems) }));
  const next = skipped.length
    ? cliText('cli.doctor.retry', 'Runtime checks skipped. Correct the settings above, then run po doctor.')
    : cliText('cli.doctor.repair', 'Run po sync, then run po doctor again.');
  output.write(palette.warning(next) + '\n');
  return 1;
}

/** The CLI and session diagnostic tool run the same read-only checks. */
export async function collectDoctorReport(environment: Record<string, string | undefined>, currentDirectory: string) {
  const homeDirectory = environment.HOME ?? cliHost.homeDirectory;
  const inheritedRoot = environment[HARNESS_ROOT_ENV];
  const repoRoot = inheritedRoot
    ? cliHost.path.resolve(inheritedRoot)
    : await resolvePoConfigurationRoot(currentDirectory, homeDirectory);
  const configReport = await collectConfigProblemsAsync(repoRoot, homeDirectory, environment);
  const sections: Section[] = [
    { label: 'config.yaml', problems: configReport.sections['config.yaml'] },
    { label: 'presets.yaml', problems: configReport.sections['presets.yaml'] },
    { label: 'domains.yaml', problems: configReport.sections['domains.yaml'] },
    { label: 'profiles.yaml', problems: configReport.sections['profiles.yaml'] },
    {
      label: 'environment',
      problems: check(() => {
        resolveInheritedPreset(environment);
        resolveInheritedModes(environment);
      }),
    },
  ];
  const skipped = sections.some((section) => section.problems.length > 0) ? ['packages', 'web build'] : [];
  if (skipped.length === 0) {
    try {
      const readiness = await syncReadiness(repoRoot, homeDirectory, environment, cliText);
      sections.push(
        { label: 'packages', problems: readiness.packages },
        { label: 'web build', problems: readiness.web },
      );
    } catch (error) {
      sections.push({ label: 'installation', problems: [messageOf(error)] });
    }
  }
  return {
    repoRoot,
    homeDirectory,
    sections,
    skipped,
    problems: sections.reduce((total, section) => total + section.problems.length, 0),
  };
}
/** Compatibility API. Executables call the command function directly. */
export class DoctorCommand {
  readonly name = DOCTOR_COMMAND;

  matches(args: string[]): boolean {
    return args[0] === this.name;
  }

  execute(
    args: string[],
    environment: Record<string, string | undefined> = process.env,
    currentDirectory = process.cwd(),
    output: DoctorOutput = process.stdout,
  ): Promise<number> {
    return runDoctor(args, environment, currentDirectory, output);
  }
}
