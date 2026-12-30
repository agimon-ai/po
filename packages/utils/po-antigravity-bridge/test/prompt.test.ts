import { expect, test } from 'vitest';

import { systemPromptText } from '../prompt.js';

test('tells agy exec is a VM that allows dynamic imports only', () => {
  const instructions = systemPromptText('', false, true);
  expect(instructions).toContain("dynamic `await import('node:fs/promises')`");
  expect(instructions).toMatch(/Static import statements, require, process/);
  expect(instructions).not.toMatch(/Do not import/);
});

test.each([true, false])('does not assume standalone file tools (exec: %s)', (hasExec) => {
  const instructions = systemPromptText('', false, hasExec);
  expect(instructions).toContain('read_file only to view video.');
  expect(instructions).toContain('file hash and line anchors');
  expect(instructions).not.toMatch(/\b(read|edit) tool\b/);
  expect(instructions.includes('pi/exec (code mode) to call files.read and files.edit')).toBe(hasExec);
});
test('does not advertise exec without the tool or in summary mode', () => {
  expect(systemPromptText('')).not.toContain('exec tool');
  expect(systemPromptText('')).toContain('unavailable, not a permission denial');
  expect(systemPromptText('', true, true)).not.toContain('exec tool');
});
