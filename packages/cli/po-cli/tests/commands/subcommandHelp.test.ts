import { stripVTControlCharacters } from 'node:util';

import { describe, expect, it, vi } from 'vitest';

import { DoctorCommand } from '../../src/cli/commands/doctor';
import { InitCommand } from '../../src/cli/commands/init';
import { runSync } from '../../src/cli/commands/sync/workflow';
import { doctorHelp, syncHelp } from '../../src/cli/help';

/** Collects what a command wrote so a help run can be checked for side effects. */
function recorder(): { write: (chunk: string) => boolean; text: () => string } {
  const chunks: string[] = [];
  return {
    write: (chunk) => {
      chunks.push(chunk);
      return true;
    },
    text: () => chunks.join(''),
  };
}

describe('subcommand help', () => {
  it('prints sync help instead of running a sync', async () => {
    const output = recorder();

    await expect(runSync(['sync', '--help'], {}, process.cwd(), output)).resolves.toBe(0);

    // Exactly the help text and nothing else: any sync work would have written
    // progress or a result line, which is what the old behaviour did.
    expect(output.text()).toBe(syncHelp());
  });

  it('prints sync help for --check --help as well', async () => {
    const output = recorder();

    await expect(runSync(['sync', '--check', '--help'], {}, process.cwd(), output)).resolves.toBe(0);

    expect(output.text()).toBe(syncHelp());
  });

  it('prints init help instead of rejecting the flag', async () => {
    const write = vi.spyOn(process.stdout, 'write').mockReturnValue(true);
    try {
      await expect(new InitCommand().execute(['init', '--help'])).resolves.toBe(0);
      const output = write.mock.calls.map(([chunk]) => String(chunk)).join('');
      expect(stripVTControlCharacters(output)).toContain('Usage: po init');
    } finally {
      write.mockRestore();
    }
  });

  it('prints doctor help without running any check', async () => {
    const output = recorder();

    await expect(new DoctorCommand().execute(['doctor', '--help'], {}, process.cwd(), output)).resolves.toBe(0);

    // Exactly the help text: a real run appends per-section result lines.
    expect(output.text()).toBe(doctorHelp());
  });
});
