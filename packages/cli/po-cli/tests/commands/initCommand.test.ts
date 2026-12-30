import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { AMBIENT_EXTENSION_FILTER, DISABLED_PI_BUILTINS, PO_EXTENSION } from '@agimon-ai/po-core/runtimePiSettings';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { InitCommand } from '../../src/cli/commands/init';

const temporaryRoots: string[] = [];

function temporaryHome(): string {
  const home = fs.mkdtempSync(path.join(os.tmpdir(), 'po-init-command-'));
  temporaryRoots.push(home);
  return home;
}

function streamedText(output: { write: ReturnType<typeof vi.fn> }): string {
  return output.write.mock.calls.flat().join('');
}

afterEach(() => {
  for (const root of temporaryRoots.splice(0)) fs.rmSync(root, { recursive: true, force: true });
});

describe('InitCommand', () => {
  it('matches only the literal init first token', () => {
    const command = new InitCommand();

    expect(command.matches(['init'])).toBe(true);
    expect(command.matches(['init', '--force'])).toBe(true);
    expect(command.matches(['initialize'])).toBe(false);
    expect(command.matches([])).toBe(false);
  });

  it('streams a branded setup, leaves Pi alone, and explains the next steps', async () => {
    const home = temporaryHome();
    const output = { write: vi.fn() };
    const command = new InitCommand();
    const poDirectory = path.join(home, '.po');
    const agentDirectory = path.join(home, '.pi', 'agent');

    await expect(command.execute(['init'], home, output, {})).resolves.toBe(0);

    const text = streamedText(output);
    expect(output.write.mock.calls.length).toBeGreaterThan(5);
    expect(text).not.toContain('\u001B[');
    expect(text).toContain('BOOT / INIT');
    expect(text).toContain('Po  INITIALIZE');
    expect(text).toContain('Po handles it.');
    expect(text).not.toContain('PO PI');
    expect(text).toContain('[1/2] WRITE CONFIGURATION');
    expect(text).toContain(`[2/2] REMOVE PI REGISTRATION`);
    expect(text).toContain(`TARGET  ${poDirectory}`);
    expect(text).toContain(`TARGET  ${agentDirectory}`);
    expect(text).toContain('PI CLEANUP\n  Pi settings carry no Po entries.');
    expect(text.indexOf('PI CLEANUP')).toBeLessThan(text.lastIndexOf('\nPO CONFIGURATION\n'));
    expect(text).toMatch(/CREATED\s+config\.yaml\s+— project trust and optional voice defaults/);
    expect(text).toMatch(/CREATED\s+presets\.yaml\s+— layers, packages, and the default preset/);
    expect(text).toMatch(/CREATED\s+domains\.yaml\s+— plugin catalog, domain groups, and aliases/);
    expect(text).toMatch(/CREATED\s+profiles\.yaml\s+— profile roots, personas, and string environment defaults/);
    expect(text).toContain(`01  Open ${poDirectory}.`);
    expect(text).toContain('po sync');
    expect(text).toContain('━━━━━━━━ READY  Edit your config, then sync it.');

    expect(fs.existsSync(agentDirectory)).toBe(false);
    expect(fs.existsSync(path.join(poDirectory, 'hooks.yaml'))).toBe(false);
    const domainsTemplate = fs.readFileSync(path.join(poDirectory, 'domains.yaml'), 'utf8');
    expect(domainsTemplate).toContain('plugins:\n  roots: []\n  entries: {}');
    expect(domainsTemplate).toContain('description: Shared skills and repository MCP only.');
    expect(domainsTemplate).toContain('#     - development');
    expect(domainsTemplate).toContain('#     - name: remote-review');

    output.write.mockClear();
    await expect(command.execute(['init'], home, output, {})).resolves.toBe(0);

    const repeatedText = streamedText(output);
    expect(repeatedText).toContain('Pi settings carry no Po entries.');
    expect(repeatedText).toContain('KEPT     config.yaml');
    expect(repeatedText).toContain('KEPT     presets.yaml');
    expect(repeatedText).toContain('KEPT     domains.yaml');
    expect(repeatedText).toContain('KEPT     profiles.yaml');
    expect(repeatedText).toContain('KEPT files retain your existing edits.');
  });

  it('seeds and reports the admitted PO_HOME instead of the stable home', async () => {
    const home = temporaryHome();
    const output = { write: vi.fn() };
    const namedHome = path.join(home, 'checkout-po', 'test');

    await expect(new InitCommand().execute(['init'], home, output, { PO_HOME: namedHome })).resolves.toBe(0);

    expect(streamedText(output)).toContain(`TARGET  ${namedHome}`);
    expect(fs.readdirSync(namedHome).sort()).toEqual(['config.yaml', 'domains.yaml', 'presets.yaml', 'profiles.yaml']);
    expect(fs.existsSync(path.join(home, '.po'))).toBe(false);
  });

  it('removes the Pi entries earlier versions registered and keeps unrelated settings', async () => {
    const home = temporaryHome();
    const output = { write: vi.fn() };
    const command = new InitCommand();
    const agentDirectory = path.join(home, '.pi', 'agent');
    const themePath = path.join(agentDirectory, 'themes', 'po-dark.json');
    fs.mkdirSync(path.dirname(themePath), { recursive: true });
    fs.writeFileSync(themePath, '{}\n');
    fs.writeFileSync(
      path.join(agentDirectory, 'settings.json'),
      `${JSON.stringify({
        defaultProvider: 'anthropic',
        extensions: [PO_EXTENSION, AMBIENT_EXTENSION_FILTER, ...DISABLED_PI_BUILTINS, './mine.ts'],
        themes: ['themes/po-dark.json', './mine.json'],
        theme: 'po-dark',
      })}\n`,
    );

    await expect(command.execute(['init'], home, output, {})).resolves.toBe(0);

    expect(JSON.parse(fs.readFileSync(path.join(agentDirectory, 'settings.json'), 'utf8'))).toEqual({
      defaultProvider: 'anthropic',
      extensions: ['./mine.ts'],
      themes: ['./mine.json'],
    });
    expect(fs.existsSync(themePath)).toBe(false);
    const text = streamedText(output);
    expect(text).toContain('Removed Po entries from Pi.');
    expect(text).toContain('Removed 2 Po entries. Unrelated settings were preserved.');
    expect(text).toContain(path.join(agentDirectory, 'settings.json'));
  });

  it('uses the Po Jade palette for an interactive terminal', async () => {
    const home = temporaryHome();
    const output = { write: vi.fn(), isTTY: true };
    const command = new InitCommand();

    await expect(command.execute(['init'], home, output, { TERM: 'xterm-256color' })).resolves.toBe(0);

    const text = streamedText(output);
    expect(text).toContain('\u001B[38;2;129;204;163m');
    expect(text).toContain('48;2;129;204;163m po sync ');
    expect(text).toContain('\u001B[1;38;2;129;204;163m');
    expect(text).toContain('\u001B[38;2;143;200;199m');
    expect(text).toContain('\u001B[0m');
  });

  it('honors NO_COLOR even for an interactive terminal', async () => {
    const home = temporaryHome();
    const output = { write: vi.fn(), isTTY: true };
    const command = new InitCommand();

    await expect(command.execute(['init'], home, output, { NO_COLOR: '1', TERM: 'xterm-256color' })).resolves.toBe(0);

    expect(streamedText(output)).not.toContain('\u001B[');
  });

  it('rejects unknown arguments before writing output or touching the home directory', async () => {
    const home = temporaryHome();
    const output = { write: vi.fn() };
    const command = new InitCommand();

    await expect(command.execute(['init', '--wipe'], home, output, {})).rejects.toThrow(
      'po init does not accept --wipe',
    );
    expect(output.write).not.toHaveBeenCalled();
    expect(fs.existsSync(path.join(home, '.pi'))).toBe(false);
  });

  it('leaves hand-edited config alone until --force is passed', async () => {
    const home = temporaryHome();
    const output = { write: vi.fn() };
    const command = new InitCommand();
    const configPath = path.join(home, '.po', 'config.yaml');

    await expect(command.execute(['init'], home, output, {})).resolves.toBe(0);
    fs.writeFileSync(configPath, 'projectTrust: never\n');

    await expect(command.execute(['init'], home, output, {})).resolves.toBe(0);
    expect(fs.readFileSync(configPath, 'utf8')).toBe('projectTrust: never\n');

    output.write.mockClear();
    await expect(command.execute(['init', '--force'], home, output, {})).resolves.toBe(0);

    expect(fs.readFileSync(configPath, 'utf8')).not.toBe('projectTrust: never\n');
    const text = streamedText(output);
    expect(text).toContain('REPLACED config.yaml');
    expect(text).toContain('REPLACED presets.yaml');
    expect(text).toContain('REPLACED domains.yaml');
    expect(text).toContain('REPLACED profiles.yaml');
    expect(text).toContain('because --force was used');
  });

  it('reports the failed configuration stage and does not begin Pi cleanup', async () => {
    const home = temporaryHome();
    const output = { write: vi.fn() };
    const directory = path.join(home, '.po');
    fs.mkdirSync(path.join(directory, 'presets.yaml'), { recursive: true });
    const command = new InitCommand();

    await expect(command.execute(['init'], home, output, {})).rejects.toThrow(
      `po init failed while writing configuration at ${directory}`,
    );

    const text = streamedText(output);
    expect(text).toContain('● FAILED Configuration setup failed.');
    expect(text).not.toContain('[2/2]');
    expect(fs.existsSync(path.join(home, '.pi', 'agent', 'settings.json'))).toBe(false);
  });

  it('reports Pi cleanup failures while retaining generated configuration', async () => {
    const home = temporaryHome();
    const output = { write: vi.fn(), isTTY: true };
    const command = new InitCommand();
    const poDirectory = path.join(home, '.po');
    const agentDirectory = path.join(home, '.pi', 'agent');
    fs.mkdirSync(agentDirectory, { recursive: true });
    fs.writeFileSync(path.join(agentDirectory, 'settings.json'), '{ not json');

    await expect(command.execute(['init'], home, output, { TERM: 'xterm-256color' })).rejects.toThrow(
      `po init failed while removing Po from Pi settings at ${agentDirectory}`,
    );

    const text = streamedText(output);
    expect(text).toContain('Pi cleanup failed.');
    expect(text).toContain('\u001B[1;38;2;233;145;133m● FAILED\u001B[0m');
    expect(text).toContain(`Your Po configuration remains at ${poDirectory}.`);
    expect(fs.existsSync(path.join(poDirectory, 'presets.yaml'))).toBe(true);
  });
});
