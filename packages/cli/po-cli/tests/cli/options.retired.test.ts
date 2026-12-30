import { describe, expect, it } from 'vitest';

import { parseHarnessArgs } from '../../src/exports/options';

describe('parseHarnessArgs retired flags', () => {
  it.each([['--output-format', 'json'], ['--output-format=vibe-lint']])('rejects %s', (...args) => {
    expect(() => parseHarnessArgs(args, {}, '/repo')).toThrow(
      '--output-format was removed (Po no longer wraps the Pi coding agent)',
    );
  });

  it.each([['--major-mode', 'copilot'], ['--major-mode=copilot']])('rejects %s and names --preset', (...args) => {
    expect(() => parseHarnessArgs(args, {}, '/repo')).toThrow('--major-mode was replaced by --preset');
  });

  it('rejects PO_MAJOR_MODE and names PO_PRESET', () => {
    expect(() => parseHarnessArgs([], { PO_MAJOR_MODE: 'copilot' }, '/repo')).toThrow(
      'PO_MAJOR_MODE was replaced by PO_PRESET',
    );
  });

  it.each([['--mode', 'json'], ['--mode=rpc'], ['--mode', 'plan,text']])('rejects Pi output mode in %s', (...args) => {
    expect(() => parseHarnessArgs(args, {}, '/repo')).toThrow('is not a mode. Use ids such as --mode plan,help.');
  });

  it('rejects PO_MODE=rpc', () => {
    expect(() => parseHarnessArgs([], { PO_MODE: 'rpc' }, '/repo')).toThrow(
      'PO_MODE selects modes; rpc is not a mode. Use ids such as --mode plan,help.',
    );
  });
});
