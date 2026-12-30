import { expect, it, vi } from 'vitest';

import { commandHelp, runProgram } from '../../src/cli/program';

it('documents nested host and database options without execution', () => {
  expect(commandHelp('host', 'register')).toContain('--origin <https-origin>');
  expect(commandHelp('host', 'pair')).toContain('--transport');
  expect(commandHelp('db', 'migrate')).toContain('--dry-run');
  expect(commandHelp('db', 'gc')).toContain('--orphans');
});

it.each([
  'host pair --transport private-secret',
  'host register --private-secret',
  'db migrate --apply --dry-run',
  'db gc --apply',
  'db status --private-secret',
])('rejects %s without echoing private values', async (line) => {
  const output = { write: vi.fn(() => true) };
  const result = runProgram(line.split(' '), output);
  await expect(result).rejects.toThrow('--help');
  await expect(result).rejects.not.toThrow('private-secret');
  expect(output.write).not.toHaveBeenCalled();
});
