import { describe, expect, it, vi } from 'vitest';

const bound = new Set<string>();
vi.mock('@agimon-ai/po-web-dashboard/core', () => ({ hasSessionProtocol: (id: string) => bound.has(id) }));
vi.mock('react-native', () => ({ AppState: {} }));

const { whenConnected } = await import('../src/services/sessionRuntime');

// A store sender throws synchronously while the protocol is unbound; a release build makes that fatal.
describe('whenConnected', () => {
  it('skips the command and reports false while the session protocol is not bound', () => {
    const run = vi.fn(() => {
      throw new Error('The session protocol is not connected.');
    });
    expect(whenConnected('s1', run)).toBe(false);
    expect(whenConnected(null, run)).toBe(false);
    expect(run).not.toHaveBeenCalled();
  });

  it('runs the command once the protocol is bound', () => {
    bound.add('s1');
    const run = vi.fn();
    expect(whenConnected('s1', run)).toBe(true);
    expect(run).toHaveBeenCalledOnce();
  });
});
