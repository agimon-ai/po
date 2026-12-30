import { GLOBAL_PO_SEED_FILES, type GlobalPoInitResult } from '@agimon-ai/po-config';

import { cliText } from '../../locale';
import { colorEnabled, createPalette, type TerminalPalette } from '../../terminalStyle';

const SECTION_RULE = '─'.repeat(72);
const READY_RULE = '━━━━━━━━';

export interface InitOutput {
  write(text: string): boolean;
  isTTY?: boolean;
}

type SeedFile = (typeof GLOBAL_PO_SEED_FILES)[number];
type SeedFileStatus = 'CREATED' | 'KEPT' | 'REPLACED';
function seedFileGuidance(fileName: SeedFile): string {
  const guidance = {
    'config.yaml': cliText('cli.init.guidance.config', 'project trust and optional voice defaults'),
    'presets.yaml': cliText('cli.init.guidance.presets', 'layers, packages, and the default preset'),
    'domains.yaml': cliText('cli.init.guidance.domains', 'plugin catalog, domain groups, and aliases'),
    'profiles.yaml': cliText('cli.init.guidance.profiles', 'profile roots, personas, and string environment defaults'),
  };
  return guidance[fileName];
}

function seedFileStatus(result: GlobalPoInitResult, fileName: SeedFile): SeedFileStatus {
  if (result.created.includes(fileName)) return 'CREATED';
  if (result.replaced.includes(fileName)) return 'REPLACED';
  if (result.preserved.includes(fileName)) return 'KEPT';
  throw new Error(
    cliText('cli.error.initUnclassified', 'po init did not classify generated file: {value1}', { value1: fileName }),
  );
}

/** Streams the init command using the same Po Jade semantic palette as the Pi TUI. */
export class InitPresenter {
  private readonly output: InitOutput;
  private readonly palette: TerminalPalette;

  constructor(output: InitOutput, environment: Record<string, string | undefined>) {
    this.output = output;
    this.palette = createPalette(colorEnabled(output, environment));
  }

  brand(): void {
    const color = this.palette;
    this.write([
      color.muted(cliText('cli.init.boot', 'BOOT / INIT')),
      `${color.accent('Po')}  ${color.heading(cliText('cli.init.initialize', 'INITIALIZE'))}`,
      color.muted(cliText('cli.init.handlesIt', 'Po handles it.')),
      `${color.accent(READY_RULE)} ${color.heading(cliText('cli.init.setup', 'SETUP'))}`,
      '',
    ]);
  }

  stage(step: number, total: number, label: string, target: string): void {
    const color = this.palette;
    this.write([
      `${color.accent(`[${String(step)}/${String(total)}]`)} ${color.strong(label)}`,
      `      ${color.muted(cliText('cli.init.target', 'TARGET'))}  ${color.path(target)}`,
    ]);
  }

  stageReady(message: string): void {
    this.write([`      ${this.palette.success(cliText('cli.init.stageReady', '● READY'))}  ${message}`]);
  }

  stageFailed(message: string, detail: readonly string[]): void {
    this.write([
      `      ${this.palette.error(cliText('cli.init.stageFailed', '● FAILED'))} ${message}`,
      ...detail.map((line) => `        ${this.palette.warning(line)}`),
    ]);
  }

  complete(config: GlobalPoInitResult, removedPiEntries: readonly string[], next = true): void {
    this.write(['', ...this.formatPiCleanup(removedPiEntries)]);
    this.write(['', ...this.formatConfigResult(config)]);
    if (!next) return;
    this.write([
      '',
      this.sectionHeading(cliText('cli.init.next', 'NEXT')),
      `  ${this.palette.accent('01')}  ${cliText('cli.init.openDirectory', 'Open {directory}.', { directory: this.palette.path(config.directory) })}`,
      `  ${this.palette.accent('02')}  ${cliText('cli.init.editYaml', 'Edit the YAML files to match how you want Po to work.')}`,
      `  ${this.palette.accent('03')}  ${cliText('cli.init.runFromRepository', 'From the repository you want to configure, run:')}`,
      '',
      `      ${this.palette.badge('po sync')}`,
      '',
      `${this.palette.success(READY_RULE)} ${this.palette.success(cliText('cli.init.ready', 'READY'))}  ${cliText('cli.init.editThenSync', 'Edit your config, then sync it.')}`,
    ]);
  }

  private formatPiCleanup(removed: readonly string[]): string[] {
    return [
      this.sectionHeading(cliText('cli.init.cleanup', 'PI CLEANUP')),
      removed.length === 0
        ? `  ${this.palette.success(cliText('cli.init.noPoSettings', 'Pi settings carry no Po entries.'))}`
        : `  ${this.palette.warning(removed.length === 1 ? cliText('cli.init.removedOne', 'Removed {count} Po entry.', { count: removed.length }) : cliText('cli.init.removedMany', 'Removed {count} Po entries.', { count: removed.length }))} ${this.palette.muted(cliText('cli.init.preservedSettings', 'Unrelated settings were preserved.'))}`,
      ...removed.map((entry) => `    ${this.palette.path(entry)}`),
    ];
  }

  private formatConfigResult(result: GlobalPoInitResult): string[] {
    const lines = [
      this.sectionHeading(cliText('cli.init.configuration', 'PO CONFIGURATION')),
      `  ${this.palette.path(result.directory)}`,
      ...GLOBAL_PO_SEED_FILES.map((fileName) => {
        const status = seedFileStatus(result, fileName);
        return `  ${this.fileStatus(status)} ${this.palette.key(fileName.padEnd(13))} ${this.palette.muted('—')} ${seedFileGuidance(fileName)}`;
      }),
    ];
    if (result.preserved.length > 0) {
      lines.push(
        `  ${this.palette.kept(cliText('cli.init.kept', 'KEPT'))} ${this.palette.muted(cliText('cli.init.preservedFiles', 'files retain your existing edits.'))}`,
      );
    }
    if (result.replaced.length > 0) {
      lines.push(
        `  ${this.palette.warning(cliText('cli.init.replaced', 'REPLACED'))} ${this.palette.muted(
          cliText('cli.init.replacedFiles', 'files were restored from the templates because --force was used.'),
        )}`,
      );
    }
    return lines;
  }

  private fileStatus(status: SeedFileStatus): string {
    const label =
      status === 'CREATED'
        ? cliText('cli.init.created', 'CREATED')
        : status === 'REPLACED'
          ? cliText('cli.init.replaced', 'REPLACED')
          : cliText('cli.init.kept', 'KEPT');
    const padded = label.padEnd(8);
    if (status === 'CREATED') return this.palette.accent(padded);
    if (status === 'REPLACED') return this.palette.warning(padded);
    return this.palette.kept(padded);
  }

  private sectionHeading(title: string): string {
    return `${this.palette.muted(SECTION_RULE)}\n${this.palette.heading(title)}`;
  }

  private write(lines: readonly string[]): void {
    this.output.write(`${lines.join('\n')}\n`);
  }
}
