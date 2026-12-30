import { describe, expect, it } from 'vitest';

import { mergePoConfigs, parsePoConfig } from '../src/services/configPolicy';

describe('notifications config', () => {
  it('reads notifications.idleCheck and rejects anything else', () => {
    expect(parsePoConfig('notifications:\n  idleCheck: true\n', 'g.yaml').notifications).toEqual({ idleCheck: true });
    expect(parsePoConfig('notifications: {}\n', 'g.yaml').notifications).toEqual({});
    expect(parsePoConfig('projectTrust: ask\n', 'g.yaml').notifications).toBeUndefined();
    expect(parsePoConfig('notifications:\n  idleCheck: "false"\n', 'g.yaml').notifications).toEqual({
      idleCheck: false,
    });
    expect(() => parsePoConfig('notifications:\n  idleCheck: "no"\n', 'g.yaml')).toThrow(/true or false/);
    expect(() => parsePoConfig('notifications:\n  other: true\n', 'g.yaml')).toThrow(/notifications/);
    expect(() => parsePoConfig('notifications: true\n', 'g.yaml')).toThrow(/notifications/);
  });

  it('lets a repository value, false included, win over the host and inherit it when unset', () => {
    const host = parsePoConfig('notifications:\n  idleCheck: true\n', 'g.yaml');
    const off = parsePoConfig('notifications:\n  idleCheck: false\n', 'r.yaml');
    expect(mergePoConfigs(host, off).notifications?.idleCheck).toBe(false);
    expect(mergePoConfigs(host, parsePoConfig('notifications: {}\n', 'r.yaml')).notifications?.idleCheck).toBe(true);
    expect(mergePoConfigs(parsePoConfig('', 'g.yaml'), parsePoConfig('', 'r.yaml')).notifications).toBeUndefined();
  });

  it('reads notifications.idleCheckModel as provider/model-id and merges it per key', () => {
    const host = parsePoConfig('notifications:\n  idleCheckModel: openai/gpt-mini\n', 'g.yaml');
    expect(host.notifications).toEqual({ idleCheckModel: 'openai/gpt-mini' });
    expect(() => parsePoConfig('notifications:\n  idleCheckModel: gpt-mini\n', 'g.yaml')).toThrow(/provider\/model-id/);
    const repo = parsePoConfig('notifications:\n  idleCheck: true\n', 'r.yaml');
    expect(mergePoConfigs(host, repo).notifications).toEqual({ idleCheck: true, idleCheckModel: 'openai/gpt-mini' });
  });

  it('validates idle check reasoning and lets the workspace override the host with off', () => {
    const host = parsePoConfig('notifications:\n  idleCheckThinking: medium\n', 'g.yaml');
    expect(mergePoConfigs(host, parsePoConfig('', 'r.yaml')).notifications?.idleCheckThinking).toBe('medium');
    const repo = parsePoConfig('notifications:\n  idleCheckThinking: off\n', 'r.yaml');
    expect(mergePoConfigs(host, repo).notifications?.idleCheckThinking).toBe('off');
    expect(() => parsePoConfig('notifications:\n  idleCheckThinking: always\n', 'g.yaml')).toThrow(
      /notifications\.idleCheckThinking/,
    );
  });

  it('reads notifications.idleCard and lets a workspace false win over the host', () => {
    const host = parsePoConfig('notifications:\n  idleCard: true\n', 'g.yaml');
    expect(host.notifications).toEqual({ idleCard: true });
    expect(
      mergePoConfigs(host, parsePoConfig('notifications:\n  idleCard: false\n', 'r.yaml')).notifications?.idleCard,
    ).toBe(false);
    expect(() => parsePoConfig('notifications:\n  idleCard: "no"\n', 'g.yaml')).toThrow(/true or false/);
  });

  it('reads notifications.idleCheckDelaySeconds as a number or the digits the settings page writes', () => {
    const host = parsePoConfig('notifications:\n  idleCheckDelaySeconds: 60\n', 'g.yaml');
    expect(host.notifications).toEqual({ idleCheckDelaySeconds: 60 });
    const repo = parsePoConfig('notifications:\n  idleCheckDelaySeconds: "300"\n', 'r.yaml');
    expect(mergePoConfigs(host, repo).notifications?.idleCheckDelaySeconds).toBe(300);
    expect(() => parsePoConfig('notifications:\n  idleCheckDelaySeconds: -1\n', 'g.yaml')).toThrow(
      /notifications\.idleCheckDelaySeconds/,
    );
  });

  it('reads notifications.alerts and merges per key with explicit false overriding host', () => {
    const host = parsePoConfig(
      'notifications:\n  alerts:\n    approvals: true\n    input: true\n    finished: true\n',
      'g.yaml',
    );
    expect(host.notifications?.alerts).toEqual({ approvals: true, input: true, finished: true });

    const repo = parsePoConfig('notifications:\n  alerts:\n    finished: false\n', 'r.yaml');
    expect(mergePoConfigs(host, repo).notifications?.alerts).toEqual({
      approvals: true,
      input: true,
      finished: false,
    });

    // Unset workspace alerts inherits host values.
    expect(mergePoConfigs(host, parsePoConfig('notifications: {}\n', 'r.yaml')).notifications?.alerts).toEqual({
      approvals: true,
      input: true,
      finished: true,
    });

    expect(() => parsePoConfig('notifications:\n  alerts:\n    unknown: true\n', 'g.yaml')).toThrow(
      /notifications\.alerts/,
    );
    expect(() => parsePoConfig('notifications:\n  alerts:\n    approvals: "yes"\n', 'g.yaml')).toThrow(/true or false/);
  });
});
