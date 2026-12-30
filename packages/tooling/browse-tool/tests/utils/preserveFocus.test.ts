import { describe, expect, it, vi } from 'vitest';

import { bindPreserveFocusExecFile, withPreservedFocus } from '../../src/utils/preserveFocus';

describe('preserveFocus', () => {
  it('restores focus via injected ProcessExecFile when a new app takes front on darwin', async () => {
    const calls: Array<{ file: string; args: readonly string[] }> = [];
    let frontChecks = 0;
    const mockExec = vi.fn(async (file: string, args: readonly string[]) => {
      calls.push({ file, args });
      if (file === 'lsappinfo' && args[0] === 'front') {
        frontChecks++;
        return {
          stdout: frontChecks === 1 ? 'ASN:0x0-0x100:' : 'ASN:0x0-0x200:',
          stderr: '',
        };
      }
      if (file === 'lsappinfo' && args[0] === 'visibleProcessList') {
        return { stdout: 'ASN:0x0-0x100:', stderr: '' };
      }
      if (file === 'lsappinfo' && args[0] === 'info') {
        return { stdout: '"pid"=4242', stderr: '' };
      }
      return { stdout: '', stderr: '' };
    });

    const result = await withPreservedFocus(async () => 'launched', mockExec, process.platform);
    expect(result).toBe('launched');
    if (process.platform === 'darwin') {
      expect(calls.some((c) => c.file === 'osascript' && c.args.some((a) => a.includes('4242')))).toBe(true);
    } else {
      expect(calls).toHaveLength(0);
    }
  });

  it('still runs launch when no ProcessExecFile is bound', async () => {
    bindPreserveFocusExecFile(undefined);
    const result = await withPreservedFocus(async () => 'ok');
    expect(result).toBe('ok');
  });
});
