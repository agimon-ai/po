import type { PoHostProcessService } from '@agimon-ai/po-core/serverPlugin';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { NodeProcessControl } from '../../src/services/processControl';
import { createTestRunnerPlatform } from '../helpers/platform';

function makeHostProcess(overrides: Partial<PoHostProcessService> = {}): PoHostProcessService {
  return {
    pid: 100,
    cwd: () => '/workspace',
    platform: 'linux',
    ...overrides,
  };
}

describe('NodeProcessControl', () => {
  afterEach(() => {
    vi.restoreAllMocks();
  });

  it('rejects invalid process identifiers without signaling', () => {
    const kill = vi.spyOn(process, 'kill');
    const control = new NodeProcessControl(createTestRunnerPlatform());

    expect(control.isAlive(0)).toBe(false);
    expect(control.isAlive(1.5)).toBe(false);
    expect(control.isAlive(Number.POSITIVE_INFINITY)).toBe(false);
    expect(control.isAlive(Number.MAX_SAFE_INTEGER + 1)).toBe(false);
    expect(control.signalGroup(-1, 'SIGTERM')).toBe(false);
    expect(control.signalGroup(Number.NaN, 'SIGTERM')).toBe(false);
    expect(control.signalGroup(Number.MAX_SAFE_INTEGER + 1, 'SIGTERM')).toBe(false);
    expect(kill).not.toHaveBeenCalled();
  });

  it('probes a valid process and signals its process group', () => {
    const kill = vi.spyOn(process, 'kill').mockReturnValue(true);
    const control = new NodeProcessControl(createTestRunnerPlatform());

    expect(control.isAlive(42)).toBe(true);
    expect(control.signalGroup(42, 'SIGTERM')).toBe(true);
    expect(kill).toHaveBeenNthCalledWith(1, 42, 0);
    expect(kill).toHaveBeenNthCalledWith(2, process.platform === 'win32' ? 42 : -42, 'SIGTERM');
  });

  it('does not mistake a permission failure for a dead process', () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
    });
    const control = new NodeProcessControl(createTestRunnerPlatform());

    expect(control.isAlive(42)).toBe(true);
    expect(control.signalGroup(42, 'SIGKILL')).toBe(false);
  });

  it('recognizes a missing process', () => {
    vi.spyOn(process, 'kill').mockImplementation(() => {
      throw Object.assign(new Error('missing'), { code: 'ESRCH' });
    });
    expect(new NodeProcessControl(createTestRunnerPlatform()).isAlive(42)).toBe(false);
  });

  it('throws without falling back to ambient process when constructed without an injected host', () => {
    const globalKill = vi.spyOn(process, 'kill');
    const control = new NodeProcessControl();

    expect(() => control.isAlive(42)).toThrow('NodeProcessControl requires an injected ProcessControlHost.');
    expect(() => control.isAlive(0)).toThrow('NodeProcessControl requires an injected ProcessControlHost.');
    expect(() => control.signalGroup(42, 'SIGTERM')).toThrow(
      'NodeProcessControl requires an injected ProcessControlHost.',
    );
    expect(globalKill).not.toHaveBeenCalled();
  });

  it('delegates signal 0 and POSIX group signaling to injected HostProcess.kill without calling process.kill', () => {
    const globalKill = vi.spyOn(process, 'kill');
    const hostKill = vi.fn<NonNullable<PoHostProcessService['kill']>>().mockReturnValue(true);
    const control = new NodeProcessControl({ hostProcess: makeHostProcess({ platform: 'darwin', kill: hostKill }) });

    expect(control.isAlive(42)).toBe(true);
    expect(control.signalGroup(42, 'SIGTERM')).toBe(true);
    expect(hostKill).toHaveBeenNthCalledWith(1, 42, 0);
    expect(hostKill).toHaveBeenNthCalledWith(2, -42, 'SIGTERM');
    expect(globalKill).not.toHaveBeenCalled();
  });

  it('preserves signal 0 return and error semantics through HostProcess.kill', () => {
    const globalKill = vi.spyOn(process, 'kill');
    const hostKill = vi
      .fn<NonNullable<PoHostProcessService['kill']>>()
      .mockReturnValueOnce(false)
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('not permitted'), { code: 'EPERM' });
      })
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('missing'), { code: 'ESRCH' });
      })
      .mockImplementationOnce(() => {
        throw null;
      });
    const control = new NodeProcessControl(makeHostProcess({ kill: hostKill }));

    expect(control.isAlive(42)).toBe(false);
    expect(control.isAlive(42)).toBe(true);
    expect(control.isAlive(42)).toBe(false);
    expect(control.isAlive(42)).toBe(true);
    expect(hostKill).toHaveBeenCalledTimes(4);
    expect(globalKill).not.toHaveBeenCalled();
  });

  it('uses HostProcess.isProcessAlive when kill is omitted and stays closed on capability-less hosts', () => {
    const globalKill = vi.spyOn(process, 'kill');
    const isProcessAlive = vi.fn((pid: number) => pid === 42);
    const livenessOnly = new NodeProcessControl(makeHostProcess({ isProcessAlive }));

    expect(livenessOnly.isAlive(42)).toBe(true);
    expect(livenessOnly.isAlive(99)).toBe(false);
    expect(livenessOnly.signalGroup(42, 'SIGTERM')).toBe(false);
    expect(isProcessAlive).toHaveBeenNthCalledWith(1, 42);
    expect(isProcessAlive).toHaveBeenNthCalledWith(2, 99);

    const edgeHost = new NodeProcessControl(makeHostProcess({ platform: 'edge' }));
    expect(edgeHost.isAlive(42)).toBe(false);
    expect(edgeHost.signalGroup(42, 'SIGTERM')).toBe(false);
    expect(globalKill).not.toHaveBeenCalled();
  });

  it('signals positive pid directly on Windows instead of negative process groups', () => {
    const globalKill = vi.spyOn(process, 'kill');
    const hostKill = vi
      .fn<NonNullable<PoHostProcessService['kill']>>()
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(true)
      .mockReturnValueOnce(false)
      .mockImplementationOnce(() => {
        throw Object.assign(new Error('unsupported'), { code: 'ENOSYS' });
      });
    const control = new NodeProcessControl({ hostProcess: makeHostProcess({ platform: 'win32', kill: hostKill }) });

    expect(control.isAlive(42)).toBe(true);
    expect(control.signalGroup(42, 'SIGTERM')).toBe(true);
    expect(control.signalGroup(42, 'SIGKILL')).toBe(false);
    expect(control.signalGroup(42, 'SIGHUP')).toBe(false);
    expect(hostKill).toHaveBeenNthCalledWith(1, 42, 0);
    expect(hostKill).toHaveBeenNthCalledWith(2, 42, 'SIGTERM');
    expect(hostKill).toHaveBeenNthCalledWith(3, 42, 'SIGKILL');
    expect(hostKill).toHaveBeenNthCalledWith(4, 42, 'SIGHUP');
    expect(globalKill).not.toHaveBeenCalled();
  });

  it('returns false without signaling when a signal is outside HostProcess.kill contract or group kill fails', () => {
    const hostKill = vi.fn<NonNullable<PoHostProcessService['kill']>>().mockImplementation(() => {
      throw Object.assign(new Error('missing'), { code: 'ESRCH' });
    });
    const control = new NodeProcessControl(makeHostProcess({ platform: 'linux', kill: hostKill }));

    expect(control.signalGroup(42, 'SIGSTOP')).toBe(false);
    expect(hostKill).not.toHaveBeenCalled();

    expect(control.signalGroup(42, 'SIGTERM')).toBe(false);
    expect(hostKill).toHaveBeenCalledOnce();
    expect(hostKill).toHaveBeenCalledWith(-42, 'SIGTERM');
  });

  it('matches native process.kill behavior when backed by the Node host platform', () => {
    const nativeIsAlive = (pid: number): boolean => {
      if (!Number.isSafeInteger(pid) || pid <= 0) return false;
      try {
        return process.kill(pid, 0);
      } catch (error) {
        return (error as { code?: string }).code !== 'ESRCH';
      }
    };
    const hostControl = new NodeProcessControl(createTestRunnerPlatform());

    expect(hostControl.isAlive(process.pid)).toBe(nativeIsAlive(process.pid));
    expect(hostControl.isAlive(process.pid)).toBe(true);
    expect(hostControl.isAlive(0)).toBe(nativeIsAlive(0));
    expect(hostControl.isAlive(-1)).toBe(nativeIsAlive(-1));
  });

  it('propagates HostGrantExpired instead of swallowing it in isAlive and signalGroup', () => {
    const expired = Object.assign(new Error('Service access expired.'), { _tag: 'HostGrantExpired' });
    const hostKill = vi.fn<NonNullable<PoHostProcessService['kill']>>().mockImplementation(() => {
      throw expired;
    });
    const control = new NodeProcessControl(makeHostProcess({ platform: 'linux', kill: hostKill }));

    expect(() => control.isAlive(42)).toThrow('Service access expired.');
    expect(() => control.signalGroup(42, 'SIGTERM')).toThrow('Service access expired.');
  });
});
